#!/usr/bin/env python3
"""Opt-in end-to-end test of the dtrove Drive code against real Google Drive.

Serves _build as Netlify would on 127.0.0.1:8888 and loads /net/realdrive.html
(a test-only bundle of OwnTrove, SyncEngine, DriveBackend and Archive) at
http://localhost:8888, the API key's allowed referrer, in headless Chromium.
Only Google's sign-in popup is replaced: the page's `google` global hands
GisTokens access tokens minted here from the test accounts' refresh tokens,
and tokeninfo still checks them.

Device A (test1) publishes, compacts, rotates to encrypted and retires the
old folder; device B (test1, fresh context) recovers from private state; the
follower (saul's test account) syncs by key, sees the retired folder vanish,
backs up the community archive, and a fresh device restores from it.
Everything the run created is deleted from both accounts at the end.

Without drive.appdata on the stored tokens, private state goes to an unshared
`trove/private-test` folder instead of appDataFolder.

Secrets (refresh tokens, client secret, access tokens, API key) never reach
stdout: every printed line goes through `scrub`.
"""

import json
import re
import sys
import time
import traceback
import urllib.error
import urllib.parse
import urllib.request
from datetime import datetime, timedelta, timezone
from pathlib import Path

from playwright.sync_api import sync_playwright

from check_net_ui import serve

HOME = Path.home()
SECRETS = HOME / 'git/grayroom/.meta/secrets'
KEY_FILE = HOME / 'git/trove/.meta/secrets/dtrove-drive-key'
PORT = 8888
BASE = f'http://localhost:{PORT}'
FILES = 'https://www.googleapis.com/drive/v3/files'
APPDATA_SCOPE = 'https://www.googleapis.com/auth/drive.appdata'
STAND_IN = 'private-test'
MAX_ANON_DOWNLOADS = 30

DRIVE_KEY = KEY_FILE.read_text().strip()
CLIENT = json.loads((SECRETS / 'google-test-client.json').read_text())['installed']
REFRESH = {a: json.loads((SECRETS / f'google-test-{a}.json').read_text())['refresh_token'] for a in ('test1', 'saul')}
_minted: dict[str, tuple[float, dict]] = {}


def scrub(text: str) -> str:
    text = text.replace(DRIVE_KEY, '<key>')
    for secret in (CLIENT['client_secret'], *REFRESH.values(), *(t['access_token'] for _, t in _minted.values())):
        text = text.replace(secret, '<secret>')
    return re.sub(r'ya29\.[\w.-]+', '<token>', re.sub(r'([?&]key=)[^&\s"\']+', r'\1<key>', text))


def say(*parts: object) -> None:
    print(scrub(' '.join(str(p) for p in parts)), flush=True)


def mint(account: str) -> dict:
    at, tok = _minted.get(account, (0.0, {}))
    if time.time() - at < 1800:
        return tok
    body = urllib.parse.urlencode({'client_id': CLIENT['client_id'], 'client_secret': CLIENT['client_secret'],
                                   'refresh_token': REFRESH[account], 'grant_type': 'refresh_token'}).encode()
    r = json.load(urllib.request.urlopen('https://oauth2.googleapis.com/token', body))
    tok = {'access_token': r['access_token'], 'expires_in': int(r['expires_in']), 'scope': r['scope']}
    _minted[account] = (time.time(), tok)
    return tok


def api(account: str, method: str, path: str, params: dict | None = None) -> dict:
    url = f'{FILES}{path}' + (f'?{urllib.parse.urlencode(params)}' if params else '')
    req = urllib.request.Request(url, method=method, headers={'Authorization': 'Bearer ' + mint(account)['access_token']})
    with urllib.request.urlopen(req) as res:
        raw = res.read()
    return json.loads(raw) if raw else {}


def by_key(path: str) -> tuple[int, dict]:
    """A metadata call by API key, as a follower's browser makes it; never alt=media."""
    req = urllib.request.Request(f'{FILES}{path}&key={DRIVE_KEY}', headers={'Referer': BASE + '/', 'Origin': BASE})
    try:
        with urllib.request.urlopen(req) as res:
            return res.status, json.load(res)
    except urllib.error.HTTPError as e:
        try:
            return e.code, json.load(e)
        except ValueError:
            return e.code, {}


def list_all(account: str, q: str) -> list[dict]:
    out, page = [], ''
    while True:
        params = {'q': q, 'fields': 'nextPageToken,files(id,name,mimeType,trashed,createdTime)', 'pageSize': 1000}
        if page:
            params['pageToken'] = page
        r = api(account, 'GET', '', params)
        out += r.get('files', [])
        page = r.get('nextPageToken', '')
        if not page:
            return out


def trove_roots(account: str, since: str = '') -> list[dict]:
    q = "name='trove' and mimeType='application/vnd.google-apps.folder' and 'root' in parents"
    return [f for f in list_all(account, q) if f['createdTime'] >= since]


def cleanup(account: str, since: str) -> int:
    """Delete every trove tree this run made, children before parents; -> files deleted."""
    doomed: list[str] = []
    todo = [f['id'] for f in trove_roots(account, since)]
    while todo:
        fid = todo.pop()
        doomed.append(fid)
        todo += [f['id'] for f in list_all(account, f"'{fid}' in parents")]
    for fid in reversed(doomed):
        try:
            api(account, 'DELETE', f'/{fid}')
        except urllib.error.HTTPError as e:
            if e.code != 404:
                raise
    left = trove_roots(account, since)
    assert not left, f'{account}: {len(left)} trove folders left after cleanup'
    return len(doomed)


class Actor:
    def __init__(self, browser, name: str, account: str, private_folder: str | None, counts: dict, problems: list):
        self.name, self.counts, self.problems = name, counts, problems
        self.ctx = browser.new_context()
        self.ctx.expose_function('mintToken', lambda acct: mint(acct))
        self.ctx.on('request', self.count)
        self.page = self.ctx.new_page()
        self.page.on('console', self.console)
        self.page.on('pageerror', lambda e: problems.append(f'{name} pageerror: {scrub(str(e))}'))
        res = self.page.goto(f'{BASE}/net/realdrive.html')
        assert res and res.ok and res.headers.get('content-security-policy'), 'test page served with the /net/ CSP'
        self.page.wait_for_function('document.documentElement.dataset.ready === "1"')
        setup = {'account': account, 'clientId': CLIENT['client_id'], 'driveKey': DRIVE_KEY}
        if private_folder:
            setup['privateFolder'] = private_folder
        self.page.evaluate('s => rd.setup(s)', setup)

    def count(self, req) -> None:
        if 'googleapis.com' in req.url:
            self.counts['api'] += 1
        if 'alt=media' in req.url:
            self.counts['anon' if 'key=' in req.url else 'token'] += 1
        elif req.url.endswith('?fields=sha256Checksum'):
            self.counts['refetch'] += 1

    def console(self, m) -> None:
        if 'Content Security Policy' in m.text:
            self.problems.append(f'{self.name} CSP: {scrub(m.text)}')
        elif m.type == 'error':
            self.counts.setdefault('console', []).append(f'{self.name}: {scrub(m.text)[:160]}')

    def ev(self, js: str, arg=None):
        return self.page.evaluate(js, arg)

    def wait(self, js: str, arg=None, timeout_s: float = 60):
        deadline = time.monotonic() + timeout_s
        while True:
            got = self.ev(js, arg)
            if got:
                return got
            if time.monotonic() > deadline:
                raise AssertionError(f'{self.name}: timed out waiting for {js}')
            self.page.wait_for_timeout(500)


SYNCED = """id => { const s = rd.engine.status().sources.find(x => x.id === id);
  return !!s && s.listedAt > 0 && !s.checking && s.have === s.files && s.queued === 0 && rd.engine.status().downloading === 0; }"""
DUMP_IDS = "id => (rd.engine.dump().find(d => d.id === id)?.records ?? []).map(r => r.id).sort()"
OWN_IDS = '() => rd.own.records().map(r => r.id).sort()'


def scenario(browser, run: str, private_folder: str | None, counts: dict, problems: list, notes: list, ids: dict) -> None:
    url = lambda n: f'https://example.com/dtrove-real/{run}/{n}'
    actor = lambda name, acct: Actor(browser, name, acct, private_folder, counts, problems)

    say('A (test1): connect, publish, vote, flush')
    a = actor('A', 'test1')
    acct = a.ev('async () => { const o = await rd.open(); return { folder: o.account.folderId, email: !!o.account.email, n: o.records().length }; }')
    old = ids['old'] = acct['folder']
    assert acct['email'] and acct['n'] == 0, acct
    status, meta = by_key(f'/{old}?fields=id,name,mimeType')
    assert status == 200 and meta['name'] == 'published', (status, meta)
    perms = api('test1', 'GET', f'/{old}/permissions', {'fields': 'permissions(type,role)'})['permissions']
    assert {'type': 'anyone', 'role': 'reader'} in perms, perms
    a.ev("""u => { const o = rd.own;
      o.addLink({ url: u.a, title: 'Real A', tags: 'games retro' });
      o.addLink({ url: u.b, tags: 'tools' });
      o.vote(u.a, 'games', 1);
      o.follow(rd.parseFollow('https://example.net/dtrove-real.jsonl'));
      o.setSetting('theme', 'dark');
      o.rename('url:https://example.net/dtrove-real.jsonl', 'nettrove');
      return o.flush(); }""", {'a': url('a'), 'b': url('b')})
    a.ev("""u => { rd.own.addLink({ url: u.c, tags: 'misc' }); rd.own.vote(u.b, 'tools', -1); return rd.own.flush(); }""", {'c': url('c'), 'b': url('b')})
    pub = a.ev('() => rd.backend.owner.listPublished()')
    assert [f['kind'] for f in pub] == ['ops', 'ops'] and all(f.get('sha256') for f in pub), pub
    priv = a.ev('() => rd.backend.owner.listPrivate()')
    assert len(priv) == 1 and priv[0]['kind'] == 'ops', priv
    a_ids = a.ev(OWN_IDS)
    assert len(a_ids) == 5 and a.ev('() => rd.own.pending()') == 0
    renewed = a.ev("""async () => { const o = rd.backend.owner;
      rd.tokens.drop(); const silent = (await o.listPublished()).length;
      rd.tokens.tok.accessToken = 'ya29.revoked'; const after401 = (await o.listPublished()).length;
      return [silent, after401]; }""")
    assert renewed == [2, 2], f'silent renewal and one retry on 401: {renewed}'

    say('follower (saul): follow the plaintext link, sync by key')
    f = actor('F', 'saul')
    f.ev('() => rd.open()')
    src = f'drive:{old}'
    f.ev("""async link => { const o = rd.own; o.follow(rd.parseFollow(link)); await o.flush();
      const e = await rd.startEngine(); await e.use(o); await e.checkNow(); }""", a.ev(f'() => rd.own.followLink("{BASE}/net/")'))
    f.wait(SYNCED, src)
    assert f.ev(DUMP_IDS, src) == a_ids, 'follower holds every record A published'
    listing = f.ev('t => rd.backend.listSource(t)', {'kind': 'drive', 'folderId': old})
    assert len(listing) == 2 and all(re.fullmatch(r'[0-9a-f]{64}', x.get('sha256', '')) for x in listing), listing
    assert sorted(x['sha256'] for x in listing) == sorted(x['sha256'] for x in pub), "key listing's sha256 = owner's upload sha256"
    tampered = f.ev("([t, m]) => rd.code(rd.backend.readFile(t, { ...m, sha256: '0'.repeat(64) }))", [{'kind': 'drive', 'folderId': old}, listing[0]])
    assert tampered == 'checksum', tampered

    say('A: compaction')
    assert a.ev('() => rd.own.compact(true)') is True
    pub = a.ev('() => rd.backend.owner.listPublished()')
    assert [x['kind'] for x in pub] == ['snapshot'], pub
    priv = a.ev('() => rd.backend.owner.listPrivate()')
    assert [x['kind'] for x in priv] == ['snapshot'], priv
    f.ev('id => rd.engine.checkNow(id)', src)
    f.wait(SYNCED, src)
    assert f.ev('id => rd.engine.status().sources.find(x => x.id === id).files', src) == 1
    assert f.ev(DUMP_IDS, src) == a_ids, 'follower folds the snapshot to the same records'

    say('A: rotate to encrypted')
    rot = a.ev(f'async () => {{ const t = await rd.own.rotate(true); return {{ folder: t.folderId, key: t.key ?? "", link: rd.own.followLink("{BASE}/net/") }}; }}')
    new = rot['folder']
    assert new != old and len(rot['key']) == 43, 'new folder, 256-bit key'
    assert not api('test1', 'GET', f'/{old}', {'fields': 'trashed'}).get('trashed'), 'old folder stays until retired'
    assert a.ev(OWN_IDS) == a_ids and a.ev('() => rd.own.encrypted')
    pub_new = a.ev('() => rd.backend.owner.listPublished()')
    assert [x['kind'] for x in pub_new] == ['ops'], pub_new

    say('B (test1, fresh context): recover from private state')
    b = actor('B', 'test1')
    got = b.ev("""async () => { const o = await rd.open();
      return { folder: o.account.folderId, enc: o.encrypted, follows: o.follows().map(f => f.source), theme: o.setting('theme'),
               names: [...o.names()], pin: o.setting('published'), device: o.device }; }""")
    assert got['folder'] == new and got['enc'], got
    assert got['follows'] == ['url:https://example.net/dtrove-real.jsonl'] and got['theme'] == 'dark', got
    assert got['names'] == [['url:https://example.net/dtrove-real.jsonl', 'nettrove']], got
    assert got['pin']['folderId'] == new and got['pin']['retired'] == old and got['pin']['key'] == rot['key']
    assert got['device'] != a.ev('() => rd.own.device')
    assert b.ev(OWN_IDS) == a_ids, 'B sees A records'
    b.ev("u => { rd.own.addLink({ url: u, tags: 'fromb' }); return rd.own.flush(); }", url('fromb'))
    a.ev('() => rd.own.refresh()')
    before_b, a_ids = a_ids, a.ev(OWN_IDS)
    assert len(a_ids) == 6 and a_ids == b.ev(OWN_IDS), 'A reads B record from the shared folder'

    say('A: retire the old folder 31 minutes on (clock skewed)')
    a.ev('() => rd.own.refresh()')
    assert not api('test1', 'GET', f'/{old}', {'fields': 'trashed'}).get('trashed'), 'not before RETIRE_AFTER_MS'
    a.ev('() => { rd.skew(31 * 60_000); return rd.own.refresh(); }')
    assert api('test1', 'GET', f'/{old}', {'fields': 'trashed'}).get('trashed') is True, 'old folder trashed'
    status, meta = by_key(f'/{old}?fields=id,trashed')
    notes.append(f'key metadata of the trashed folder: HTTP {status} {json.dumps(meta)[:120]}')
    status, meta = by_key('?' + urllib.parse.urlencode({'q': f"'{old}' in parents and trashed=false", 'fields': 'files(id)'}))
    notes.append(f'key listing of the trashed folder: HTTP {status} {json.dumps(meta)[:120]}')
    for child in meta.get('files', []):
        status, cm = by_key(f"/{child['id']}?fields=id,trashed,explicitlyTrashed")
        notes.append(f'key metadata of a file in it: HTTP {status} {json.dumps(cm)[:120]}')

    say('follower: the retired folder vanishes; the encrypted link syncs')
    trashed_at, listings = time.monotonic(), 0
    while True:
        f.ev('id => rd.engine.checkNow(id)', src)
        listings += 1
        st = f.ev('id => rd.engine.status().sources.find(x => x.id === id)', src)
        if st['vanished'] or time.monotonic() - trashed_at > 300:
            break
        f.page.wait_for_timeout(5000)
    notes.append(f'follower saw the trashed folder vanish after {time.monotonic() - trashed_at:.0f} s and {listings} listings')
    assert st['vanished'] and st['lastError']['code'] == 'notfound', st
    notes.append(f"follower's view of the trashed folder: {st['lastError']['message']}")
    new_src = f'drive:{new}'
    f.ev('async link => { rd.own.follow(rd.parseFollow(link)); await rd.own.flush(); await rd.engine.checkNow(); }', rot['link'])
    f.wait(SYNCED, new_src)
    st = f.ev('id => rd.engine.status().sources.find(x => x.id === id)', new_src)
    assert st['unreadable'] == 0 and st['rejected'] == 0, st
    assert f.ev(DUMP_IDS, new_src) == a_ids, 'follower decrypts every record'
    wrong = f.ev("""async t => { const l = await rd.backend.listSource(t);
      const b = await rd.backend.readFile(t, l[0]); return new TextDecoder().decode(b.slice(0, 64)).includes('dtrove-real'); }""", {'kind': 'drive', 'folderId': new})
    assert not wrong, 'published bytes are not plaintext'

    say('follower: archive backup, then a fresh device restores from it')
    info = f.ev('() => rd.newArchive().backup(rd.engine, new Set(rd.own.follows().map(f => f.source)))')
    assert info['sources'] == 2 and info['records'] >= 2 * len(a_ids) - 1, info
    index = next(x for x in f.ev('() => rd.backend.owner.listPrivate()') if x['name'] == 'archive.jsonl.gz')
    again = f.ev('() => rd.archive.backup(rd.engine, new Set(rd.own.follows().map(f => f.source)))')
    assert again['records'] == info['records'] and again['at'] > info['at'], again
    indexes = [x for x in f.ev('() => rd.backend.owner.listPrivate()') if x['name'] == 'archive.jsonl.gz']
    assert [x['id'] for x in indexes] == [index['id']] and indexes[0]['sha256'] != index['sha256'], 'index rewritten in place'
    stale = f.ev("""async ([cur, old]) => {
      const bytes = new Uint8Array([1]);
      return [await rd.code(rd.backend.owner.writePrivate(cur.name, bytes, { id: cur.id, sha256: old.sha256 })),
              await rd.code(rd.backend.owner.writePrivate(cur.name, bytes))]; }""", [indexes[0], index])
    assert stale == ['changed', 'changed'], stale
    c = actor('C', 'saul')
    before = counts['anon']
    seeded = c.ev("""async () => { const o = await rd.open(); const e = await rd.startEngine();
      const seeded = await rd.newArchive().restore(e, o.follows()); await e.use(o); return seeded; }""")
    assert sorted(seeded) == sorted([src, new_src]), seeded
    c.ev('() => rd.engine.checkNow()')
    c.wait(SYNCED, new_src)
    assert c.ev(DUMP_IDS, new_src) == a_ids
    assert c.ev(DUMP_IDS, src) == before_b, 'the retired folder lives on in the archive'
    assert counts['anon'] == before, f'restore downloaded {counts["anon"] - before} files the archive covered'
    assert c.ev('id => rd.engine.status().sources.find(x => x.id === id).vanished', src), 'restored as vanished'

    for x in (a, b, f, c):
        x.ctx.close()


def main() -> None:
    run = datetime.now(timezone.utc).strftime('%Y%m%dT%H%M%S')
    since = (datetime.now(timezone.utc) - timedelta(minutes=5)).strftime('%Y-%m-%dT%H:%M:%S')
    granted = {a: APPDATA_SCOPE in mint(a)['scope'].split() for a in REFRESH}
    private_folder = None if all(granted.values()) else STAND_IN
    say(f'run {run}; drive.appdata granted: {granted}; private state in',
        'appDataFolder' if private_folder is None else f'trove/{STAND_IN} (stand-in)')
    for a in REFRESH:
        assert not trove_roots(a), f'{a} already has a trove folder; delete it before this test'
    counts: dict = {'anon': 0, 'token': 0, 'api': 0, 'refetch': 0}
    problems: list[str] = []
    notes: list[str] = []
    ids: dict[str, str] = {}
    srv, _ = serve(sys.argv[1], PORT)
    failed = False
    try:
        with sync_playwright() as pw:
            browser = pw.chromium.launch(headless=True)
            try:
                scenario(browser, run, private_folder, counts, problems, notes, ids)
            finally:
                browser.close()
    except Exception:
        failed = True
        say('FAIL\n' + traceback.format_exc())
    finally:
        srv.shutdown()
        for a in REFRESH:
            say(f'cleanup {a}: deleted {cleanup(a, since)} files and folders')
        if 'old' in ids:
            status, meta = by_key(f"/{ids['old']}?fields=id,trashed")
            notes.append(f'key metadata of the deleted folder: HTTP {status} {json.dumps(meta)[:120]}')
            status, meta = by_key('?' + urllib.parse.urlencode({'q': f"'{ids['old']}' in parents and trashed=false", 'fields': 'files(id)'}))
            notes.append(f'key listing of the deleted folder: HTTP {status} {json.dumps(meta)[:120]}')
    say(f"downloads: {counts['anon']} by key, {counts['token']} by token; {counts['api']} Google API requests,",
        f"{counts['refetch']} checksum re-reads after upload")
    for n in notes:
        say('note:', n)
    for m in counts.get('console', []):
        say('console:', m)
    if counts['anon'] > MAX_ANON_DOWNLOADS:
        problems.append(f"{counts['anon']} key downloads, over {MAX_ANON_DOWNLOADS}")
    if problems:
        say('FAIL:\n  ' + '\n  '.join(problems))
    if failed or problems:
        sys.exit(1)
    if private_folder:
        say('NOTE: appDataFolder untested; re-consent the test accounts with drive.appdata')
    say('PASS')


if __name__ == '__main__':
    main()
