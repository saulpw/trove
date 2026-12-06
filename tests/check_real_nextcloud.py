#!/usr/bin/env python3
"""Opt-in end-to-end test of the dtrove Nextcloud code against a real Nextcloud.

Serves _build on http://localhost:8888 (and :8889, an origin webapppassword
does not list) with the site CSP, connect-src widened to the local Nextcloud
(the site allows any https: host; the local server is plain http), and loads
/realnc.html (a test-only bundle of OwnTrove, SyncEngine and NextcloudBackend)
in headless Chromium.  Nextcloud is addressed as 127.0.0.1:8080, cross-site
as in production.  Nothing is replaced: A logs in through the real
webapppassword popup, other devices paste app passwords minted with occ.

Users: NC_TEST_USER (A) and trovetest2 (B, created if absent and then
deleted).  Every trove tree, share, trashbin entry and auth token the run
made is removed at the end, pass or fail.

Creds come from .meta/secrets/nextcloud-local-env; every printed line goes
through `scrub`, which removes passwords, app passwords and share tokens.
"""

import base64
import http.server
import json
import os
import re
import secrets
import subprocess
import sys
import threading
import time
import traceback
import urllib.error
import urllib.request
from datetime import datetime, timezone
from pathlib import Path

from playwright.sync_api import sync_playwright

from check_net_ui import netlify_rules

TROVE = Path.home() / 'git/trove'
ENV_FILE = TROVE / '.meta/secrets/nextcloud-local-env'
NC_DIR = Path.home() / '.cache/nextcloud/nextcloud'
NC = 'http://127.0.0.1:8080'
PORT, BAD_PORT = 8888, 8889
USER_B = 'trovetest2'

ENV = dict(line.split('=', 1) for line in ENV_FILE.read_text().splitlines() if '=' in line)
USER_A = ENV['NC_TEST_USER']
SECRETS = [v for k, v in ENV.items() if 'PASS' in k and v]


def scrub(text: str) -> str:
    for s in sorted(SECRETS, key=len, reverse=True):
        text = text.replace(s, '<secret>')
    return re.sub(r'Basic [A-Za-z0-9+/=]{8,}', 'Basic <secret>', text)


def say(*parts: object) -> None:
    print(scrub(' '.join(str(p) for p in parts)), flush=True)


def occ(*args: str, env: dict | None = None) -> str:
    r = subprocess.run(['php', 'occ', '--no-warnings', *args], cwd=NC_DIR, capture_output=True, text=True,
                       env={'PATH': '/usr/bin:/bin', **(env or {})})
    if r.returncode:
        raise RuntimeError(scrub(f'occ {args[0]}: exit {r.returncode}: {r.stdout[-300:]} {r.stderr[-300:]}'))
    return r.stdout


def token_ids(user: str) -> set[int]:
    return {t['id'] for t in json.loads(occ('user:auth-tokens:list', user, '--output=json'))}


def mint(user: str, password: str) -> str:
    """A permanent app password (Settings > Security's kind), never printed."""
    out = occ('user:auth-tokens:add', '--password-from-env', '--name=trove-real-test', user, env={'NC_PASS': password})
    pw = out.strip().splitlines()[-1].strip()
    SECRETS.append(pw)
    return pw


def basic(user: str, pw: str) -> str:
    return 'Basic ' + base64.b64encode(f'{user}:{pw}'.encode()).decode()


def http_call(method: str, url: str, auth: str, headers: dict | None = None) -> tuple[int, bytes]:
    req = urllib.request.Request(url, method=method, headers={'Authorization': auth, **(headers or {})})
    try:
        with urllib.request.urlopen(req) as res:
            return res.status, res.read()
    except urllib.error.HTTPError as e:
        return e.code, e.read()


def dav_status(user: str, pw: str, path: str) -> int:
    return http_call('PROPFIND', f'{NC}/remote.php/dav/files/{user}/{path}', basic(user, pw), {'Depth': '0'})[0]


OCS_SHARES = f'{NC}/ocs/v2.php/apps/files_sharing/api/v1/shares'


def shares(user: str, pw: str) -> list[dict]:
    status, body = http_call('GET', f'{OCS_SHARES}?format=json', basic(user, pw), {'OCS-APIRequest': 'true'})
    assert status == 200, f'list shares: HTTP {status}'
    return json.loads(body)['ocs']['data']


def delete_share(user: str, pw: str, sid: str) -> int:
    return http_call('DELETE', f'{OCS_SHARES}/{sid}?format=json', basic(user, pw), {'OCS-APIRequest': 'true'})[0]


def serve(root: str, port: int):
    """_build with the site's `/*` headers, connect-src widened to the local http Nextcloud."""
    headers, _ = netlify_rules()
    site = next(v for p, v in headers if p.pattern == '^/.*$')
    csp = site['Content-Security-Policy'].replace('connect-src ', f'connect-src {NC} ')

    class Handler(http.server.SimpleHTTPRequestHandler):
        def log_message(self, format: str, *args: object) -> None:  # noqa: A002
            del format, args

        def end_headers(self):
            self.send_header('Content-Security-Policy', csp)
            super().end_headers()

    srv = http.server.ThreadingHTTPServer(('127.0.0.1', port), lambda *a: Handler(*a, directory=root))
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    return srv


class Run:
    def __init__(self):
        self.results: list[tuple[str, bool]] = []
        self.problems: list[str] = []
        self.notes: list[str] = []

    def check(self, name: str, ok: bool, detail: object = '') -> bool:
        self.results.append((name, bool(ok)))
        say(f'PASS {name}' if ok else f'FAIL {name} -- {detail}')
        return bool(ok)


class Actor:
    def __init__(self, browser, run: Run, name: str, port: int = PORT, nc_login: tuple[str, str] | None = None):
        self.name = name
        self.ctx = browser.new_context()
        if nc_login:
            ui = self.ctx.new_page()
            ui.goto(f'{NC}/login')
            ui.fill('input[name="user"]', nc_login[0])
            ui.fill('input[name="password"]', nc_login[1])
            ui.locator('button[type="submit"], input[type="submit"]').first.click()
            ui.wait_for_url('**/apps/**', timeout=30000)
            ui.close()
        self.page = self.ctx.new_page()
        self.page.on('console', lambda m: self.console(run, m))
        self.page.on('pageerror', lambda e: run.problems.append(f'{name} pageerror: {scrub(str(e))}'))
        res = self.page.goto(f'http://localhost:{port}/realnc.html')
        assert res and res.ok and res.headers.get('content-security-policy'), 'test page served with the site CSP'
        self.page.wait_for_function('document.documentElement.dataset.ready === "1"')

    def console(self, run: Run, m) -> None:
        if 'Content Security Policy' in m.text:
            run.problems.append(f'{self.name} CSP: {scrub(m.text)}')

    def ev(self, js: str, arg=None):
        return self.page.evaluate(js, arg)

    def wait(self, js: str, arg=None, timeout_s: float = 60):
        deadline = time.monotonic() + timeout_s
        while True:
            got = self.ev(js, arg)
            if got:
                return got
            if time.monotonic() > deadline:
                raise AssertionError(f'{self.name}: timed out waiting for {js[:80]}')
            self.page.wait_for_timeout(300)


SYNCED = """id => { const s = rn.engine.status().sources.find(x => x.id === id);
  return !!s && s.listedAt > 0 && !s.checking && s.have === s.files && s.queued === 0 && rn.engine.status().downloading === 0; }"""
DUMP_IDS = "id => (rn.engine.dump().find(d => d.id === id)?.records ?? []).map(r => r.id).sort()"
OWN_IDS = '() => rn.own.records().map(r => r.id).sort()'
OPEN = """async () => { const o = await rn.open();
  return { folder: o.account.folderId, email: o.account.email, target: o.account.target, n: o.records().length,
           follows: o.follows().map(f => f.source), theme: o.setting('theme') ?? null, names: [...o.names()] }; }"""
FOLLOW = 'async t => { const e = rn.engine ?? await rn.startEngine(); return e.follow(t); }'
OWN_FOLLOW = 'async t => { rn.own.follow(t); await rn.own.flush(); await rn.engine.checkNow(); return rn.sourceId(t); }'


def scenario(browser, run: Run, pw: dict) -> None:
    stamp = datetime.now(timezone.utc).strftime('%Y%m%dT%H%M%S')
    url = lambda n: f'https://example.com/nc-real/{stamp}/{n}'
    check = run.check
    actor = lambda name, **kw: Actor(browser, run, name, **kw)
    pasted = lambda user: {'base': NC, 'mode': 'pasted', 'loginName': user, 'password': pw[user]}

    say('1. owner A: popup login, publish, second device, compaction')
    a = actor('A', nc_login=(USER_A, ENV['NC_TEST_PASS']))
    a.ev('s => rn.setup(s)', {'base': NC, 'mode': 'popup'})
    acct = a.ev(OPEN)
    old, a_target = acct['folder'], acct['target']
    if a_target and a_target.get('token'):
        SECRETS.append(a_target['token'])
    check('A logs in through the webapppassword popup and opens trove/published',
          old == 'trove/published' and acct['n'] == 0 and a_target and a_target['kind'] == 'nc' and a_target['base'] == NC, acct)
    share = [s for s in shares(USER_A, pw[USER_A]) if s['path'] == '/trove/published']
    check('trove/published is shared read-only by link',
          len(share) == 1 and share[0]['share_type'] == 3 and share[0]['token'] == a_target['token'] and share[0]['permissions'] & 1, share)
    a.ev("""u => { const o = rn.own;
      o.addLink({ url: u.a, title: 'Real A', tags: 'games retro' });
      o.addLink({ url: u.b, tags: 'tools' });
      o.vote(u.a, 'games', 1);
      o.follow(rn.parseFollow('https://example.net/nc-real.jsonl'));
      o.setSetting('theme', 'dark');
      o.rename('url:https://example.net/nc-real.jsonl', 'nettrove');
      return o.flush(); }""", {'a': url('a'), 'b': url('b')})
    pub = a.ev('() => rn.backend.owner.listPublished()')
    priv = a.ev('() => rn.backend.owner.listPrivate()')
    check('flush writes one published ops file with its sha256 and one private one',
          [f['kind'] for f in pub] == ['ops'] and re.fullmatch(r'[0-9a-f]{64}', pub[0].get('sha256', ''))
          and [f['kind'] for f in priv] == ['ops'] and a.ev('() => rn.own.pending()') == 0, (pub, priv))
    a_ids = a.ev(OWN_IDS)

    a2 = actor('A2')
    a2.ev('s => rn.setup(s)', pasted(USER_A))
    got = a2.ev(OPEN)
    check('a second device with a pasted app password opens the same trove and sees A\'s links',
          got['folder'] == old and a2.ev(OWN_IDS) == a_ids and len(a_ids) == 3, got)
    check('private files (follows, settings, nicknames) survive a reopen',
          got['follows'] == ['url:https://example.net/nc-real.jsonl'] and got['theme'] == 'dark'
          and got['names'] == [['url:https://example.net/nc-real.jsonl', 'nettrove']], got)
    a2.ev("u => { rn.own.addLink({ url: u, tags: 'froma2' }); return rn.own.flush(); }", url('froma2'))
    a.ev('() => rn.own.refresh()')
    a_ids = a.ev(OWN_IDS)
    check('A reads the second device\'s link on refresh', len(a_ids) == 4 and a_ids == a2.ev(OWN_IDS), a_ids)

    h0 = a.ev("() => rn.rewrite('race.bin', 1)")
    for x, byte in ((a, 2), (a2, 3)):
        x.ev('([b, h]) => { window._race = rn.rewrite("race.bin", b, h); }', [byte, h0['held']])
    r = [x.ev('() => window._race') for x in (a, a2)]
    codes = sorted(x['code'] for x in r)
    check('concurrent writePrivate from two devices: one wins, the loser gets changed', h0['code'] == 'ok' and codes == ['changed', 'ok'], r)
    if codes == ['changed', 'ok']:
        winner, loser = (a, a2) if r[0]['code'] == 'ok' else (a2, a)
        lost = r[0] if loser is a else r[1]
        won = r[1] if loser is a else r[0]
        retry = loser.ev('h => rn.rewrite("race.bin", 4, h)', lost['held'])
        read = 'id => rn.backend.owner.readPrivate(id).then(b => Array.from(b))'
        check('the loser\'s changed names the winner\'s bytes; its retry lands and both devices read it',
              lost['held']['sha256'] == won['held']['sha256'] and retry['code'] == 'ok'
              and winner.ev(read, h0['held']['id']) == [4] == loser.ev(read, h0['held']['id']), (lost, won, retry))
    a.ev('id => rn.backend.owner.trash(id)', h0['held']['id'])

    check('compaction leaves one snapshot in each space', a.ev('() => rn.own.compact(true)') is True
          and [f['kind'] for f in a.ev('() => rn.backend.owner.listPublished()')] == ['snapshot']
          and [f['kind'] for f in a.ev('() => rn.backend.owner.listPrivate()')] == ['snapshot'])
    check('compaction keeps every record', a.ev(OWN_IDS) == a_ids)

    say('2. stranger: no login, follows A\'s share')
    s = actor('S')
    s.ev('s => rn.setup(s)', {'base': NC, 'mode': 'none'})
    src = s.ev(FOLLOW, a_target)
    s.wait(SYNCED, src)
    check('a stranger folds A\'s links from the public share', s.ev(DUMP_IDS, src) == a_ids, s.ev(DUMP_IDS, src))
    listing = s.ev('t => rn.backend.listSource(t)', a_target)
    run.notes.append(f'public listing: {len(listing)} file(s), sha256 present: {any(f.get("sha256") for f in listing)}')

    say('3. B and A follow each other; B saves one of A\'s links')
    b = actor('B')
    b.ev('s => rn.setup(s)', pasted(USER_B))
    b_acct = b.ev(OPEN)
    b_target = b_acct['target']
    SECRETS.append(b_target['token'])
    b.ev("u => { rn.own.addLink({ url: u, tags: 'fromb' }); return rn.own.flush(); }", url('fromb'))
    b.ev('() => rn.startEngine()')
    a.ev('() => rn.startEngine()')
    a_src = b.ev(OWN_FOLLOW, a_target)
    b_src = a.ev(OWN_FOLLOW, b_target)
    b.wait(SYNCED, a_src)
    fields = b.ev('u => rn.saveFollowed(u)', url('a'))
    check('B saves A\'s link with via "nextcloud", never the share URL',
          fields.get('via') == 'nextcloud' and b_target['token'] not in json.dumps(fields) and a_target['token'] not in json.dumps(fields), fields)
    a.ev('id => rn.engine.checkNow(id)', b_src)
    a.wait(SYNCED, b_src)
    recs = a.ev("id => rn.engine.dump().find(d => d.id === id).records", b_src)
    saves = [x for x in recs if x['type'] == 'save']
    check('A folds B\'s save from B\'s share', len(saves) == 1 and saves[0]['url'] == url('a') and saves[0]['via'] == 'nextcloud'
          and any(x['type'] == 'link' and x['url'] == url('fromb') for x in recs), recs)

    say('1/2. A rotates to an encrypted share; the old one retires')
    rot = a.ev('async () => { const t = await rn.own.rotate(true); return { folder: rn.own.account.folderId, target: t }; }')
    new, new_target = rot['folder'], rot['target']
    SECRETS.extend([new_target['token'], new_target.get('key', '')])
    check('rotate() publishes to a new shared folder with a key',
          new.startswith('trove/published-') and new_target['token'] != a_target['token'] and len(new_target.get('key', '')) == 43
          and a.ev(OWN_IDS) == a_ids and a.ev('() => rn.own.encrypted'), rot)
    check('the old folder stays until retired', dav_status(USER_A, pw[USER_A], old) == 207)
    new_src = s.ev(FOLLOW, new_target)
    s.wait(SYNCED, new_src)
    st = s.ev('id => rn.engine.status().sources.find(x => x.id === id)', new_src)
    check('the stranger follows the new share and decrypts every record',
          s.ev(DUMP_IDS, new_src) == a_ids and st['unreadable'] == 0 and st['rejected'] == 0, st)
    a.ev('() => rn.own.refresh()')
    check('not retired before RETIRE_AFTER_MS', dav_status(USER_A, pw[USER_A], old) == 207)
    a.ev('() => { rn.skew(31 * 60_000); return rn.own.refresh(); }')
    check('31 minutes on (clock skewed), refresh deletes the old folder', dav_status(USER_A, pw[USER_A], old) == 404)
    check('the old share is gone with it', not [x for x in shares(USER_A, pw[USER_A]) if x['path'] == '/trove/published'])
    deadline = time.monotonic() + 60
    while True:
        s.ev('id => rn.engine.checkNow(id)', src)
        st = s.ev('id => rn.engine.status().sources.find(x => x.id === id)', src)
        if st['vanished'] or time.monotonic() > deadline:
            break
        s.page.wait_for_timeout(1000)
    check('the stranger sees the retired share vanish (notfound)', st['vanished'] and (st.get('lastError') or {}).get('code') == 'notfound', st)

    say('5. errors')
    b_share = [x for x in shares(USER_B, pw[USER_B]) if x['token'] == b_target['token']]
    deleted = len(b_share) == 1 and delete_share(USER_B, pw[USER_B], b_share[0]['id']) == 200
    got = s.ev('t => rn.why(rn.backend.listSource(t))', b_target)
    check('a deleted share gives notfound to the stranger', deleted and got['code'] == 'notfound', got)
    got = a2.ev('([b, u]) => rn.login(b, u, "wrong-app-password")', [NC, USER_A])
    check('a wrong app password gives auth', got == 'auth', got)
    x = actor('X', port=BAD_PORT)
    got = [x.ev('([b, u, p]) => rn.login(b, u, p)', [NC, USER_A, pw[USER_A]])]
    x.ev('s => rn.setup(s)', {'base': NC, 'mode': 'none'})
    got.append(x.ev('t => rn.code(rn.backend.listSource(t))', new_target))
    check('an origin webapppassword does not list gives network (login and public read)', got == ['network', 'network'], got)

    for y in (a, a2, s, b, x):
        y.ctx.close()


def cleanup(user: str, pw: str, before: set[int]) -> None:
    status, _ = http_call('DELETE', f'{NC}/remote.php/dav/files/{user}/trove', basic(user, pw))
    left = [x for x in shares(user, pw) if x['path'].startswith('/trove')]
    for x in left:
        delete_share(user, pw, x['id'])
    occ('trashbin:cleanup', user)
    gone = dav_status(user, pw, 'trove') == 404 and not [x for x in shares(user, pw) if x['path'].startswith('/trove')]
    tokens = token_ids(user) - before
    for tid in tokens:
        occ('user:auth-tokens:delete', user, str(tid))
    say(f'cleanup {user}: trove DELETE {status}, {len(left)} leftover share(s), {len(tokens)} token(s) deleted;',
        'clean' if gone else 'NOT CLEAN')
    assert gone, f'{user}: trove or shares left after cleanup'


def main() -> None:
    t0 = time.monotonic()
    run = Run()
    pw: dict[str, str] = {}
    before: dict[str, set[int]] = {}
    created_b = False
    servers = []
    failed = False
    try:
        users = json.loads(occ('user:list', '--output=json'))
        pass_b = secrets.token_urlsafe(18)
        SECRETS.append(pass_b)
        created_b = USER_B not in users
        occ('user:add' if created_b else 'user:resetpassword', '--password-from-env', USER_B, env={'OC_PASS': pass_b})
        for user in (USER_A, USER_B):
            before[user] = token_ids(user)
        pw[USER_A] = mint(USER_A, ENV['NC_TEST_PASS'])
        pw[USER_B] = mint(USER_B, pass_b)
        for user in (USER_A, USER_B):
            assert dav_status(user, pw[user], 'trove') == 404, f'{user} already has a trove folder; delete it before this test'
        servers = [serve(sys.argv[1], p) for p in (PORT, BAD_PORT)]
        with sync_playwright() as p:
            browser = p.chromium.launch(headless=True)
            try:
                scenario(browser, run, pw)
            finally:
                browser.close()
    except Exception:
        failed = True
        say('FAIL (aborted)\n' + traceback.format_exc())
    finally:
        for srv in servers:
            srv.shutdown()
        for user in (USER_A, USER_B):
            if user in pw:
                try:
                    cleanup(user, pw[user], before[user])
                except Exception as e:
                    failed = True
                    say(f'cleanup {user} FAILED: {e}')
        if created_b:
            occ('user:delete', USER_B)
            say(f'cleanup: deleted user {USER_B}')
        for ip in ('127.0.0.1', '::1'):
            subprocess.run(['php', 'occ', 'security:bruteforce:reset', ip], cwd=NC_DIR, capture_output=True)
    for n in run.notes:
        say('note:', n)
    if run.problems:
        say('FAIL:\n  ' + '\n  '.join(run.problems))
    bad = [n for n, ok in run.results if not ok]
    say(f'{len(run.results) - len(bad)}/{len(run.results)} checks passed in {time.monotonic() - t0:.0f} s')
    if failed or bad or run.problems:
        sys.exit(1)
    say('PASS')


if __name__ == '__main__':
    main()
