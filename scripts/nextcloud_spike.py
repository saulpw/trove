#!/usr/bin/env python3
"""Nextcloud CORS spike (todo/nextcloud-backend.md step 1).

Serves a blank page on http://localhost:8888 (an allowed origin) and
http://localhost:8889 (not allowed), drives headless Chromium, and runs every
request goodlinks would make against a Nextcloud with webapppassword installed.
Nextcloud is addressed as 127.0.0.1 so the page and server are cross-site, as
goodlinks.pw and a real Nextcloud would be; the cookie probe also tries the
same-site name (localhost).

Creds come from .meta/secrets/nextcloud-local-env and never reach output.
Writes .meta/spikes/nextcloud-cors-<date>.json; prints a summary.
"""

import hashlib
import http.server
import json
import subprocess
import sys
import threading
from datetime import date
from pathlib import Path

from playwright.sync_api import sync_playwright

TROVE = Path.home() / 'git/trove'
ENV_FILE = TROVE / '.meta/secrets/nextcloud-local-env'
SPIKES = TROVE / '.meta/spikes'
NC_DIR = Path.home() / '.cache/nextcloud/nextcloud'


def load_env() -> dict:
    env = {}
    for line in ENV_FILE.read_text().splitlines():
        if '=' in line:
            k, v = line.split('=', 1)
            env[k] = v
    return env


ENV = load_env()
SECRETS = [v for k, v in ENV.items() if 'PASS' in k]


def scrub(obj):
    s = json.dumps(obj)
    for secret in SECRETS:
        if secret:
            s = s.replace(secret, '<secret>')
    return json.loads(s)


class Blank(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        self.send_response(200)
        self.send_header('Content-Type', 'text/html')
        self.end_headers()
        self.wfile.write(b'<!doctype html><title>spike</title>')

    def log_message(self, format, *args):  # noqa: A002
        del format, args


def serve(port: int):
    srv = http.server.ThreadingHTTPServer(('127.0.0.1', port), Blank)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    return srv


def occ(*args: str, env_extra: dict | None = None) -> str:
    return subprocess.run(['php', 'occ', *args], cwd=NC_DIR, capture_output=True, text=True,
                          env={'PATH': '/usr/bin:/bin', **(env_extra or {})}).stdout


# One fetch, reported as data: a CORS failure is a TypeError with no status.
REQ_JS = """
async ([method, url, opts]) => {
  const init = {method, headers: opts.headers || {}, credentials: opts.credentials || 'omit'};
  if (opts.body !== undefined) init.body = opts.body;
  if (opts.keepalive) init.keepalive = true;
  try {
    const r = await fetch(url, init);
    const text = await r.text();
    const headers = {};
    for (const [k, v] of r.headers) headers[k] = v;
    return {status: r.status, headers, body: text.slice(0, opts.bodyMax || 600)};
  } catch (e) {
    return {error: String(e)};
  }
}
"""


def basic(user: str, pw: str) -> str:
    import base64
    return 'Basic ' + base64.b64encode(f'{user}:{pw}'.encode()).decode()


def main() -> int:
    results: dict = {'date': date.today().isoformat(), 'nextcloud': occ('status', '--output=json').strip(),
                     'webapppassword': occ('app:list', '--output=json')}
    try:
        apps = json.loads(results['webapppassword'])
        results['webapppassword'] = apps['enabled'].get('webapppassword')
        results['nextcloud'] = json.loads(results['nextcloud'])['versionstring']
    except (ValueError, KeyError):
        pass
    nc = 'http://127.0.0.1:8080'
    nc_same_site = 'http://localhost:8080'
    user, pw = ENV['NC_TEST_USER'], ENV['NC_TEST_PASS']
    servers = [serve(8888), serve(8889)]
    probes: dict = {}
    try:
        with sync_playwright() as p:
            browser = p.chromium.launch(headless=True)
            ctx = browser.new_context()
            page = ctx.new_page()
            page.goto('http://localhost:8888/')

            def req(name, method, url, **opts):
                r = page.evaluate(REQ_JS, [method, url, opts])
                probes[name] = {'req': f'{method} {url}', **r}
                return r

            # 1. Login Flow v2 from the origin.
            r = req('loginflow.start', 'POST', f'{nc}/index.php/login/v2')
            app_pw = None
            if 'status' in r and r['status'] == 200:
                flow = json.loads(r['body'] if len(r['body']) < 600 else page.evaluate(
                    "u => fetch(u, {method: 'POST'}).then(r => r.text())", f'{nc}/index.php/login/v2'))
                req('loginflow.poll-before', 'POST', flow['poll']['endpoint'],
                    headers={'Content-Type': 'application/x-www-form-urlencoded'},
                    body=f"token={flow['poll']['token']}")
                # Complete the flow as the user would, in a Nextcloud window.
                ui = ctx.new_page()
                steps = []
                try:
                    ui.goto(flow['login'])
                    steps.append(ui.url)
                    ui.get_by_role('button', name='Log in').first.click(timeout=8000)
                    ui.fill('input[name="user"]', user, timeout=8000)
                    ui.fill('input[name="password"]', pw)
                    ui.locator('button[type="submit"], input[type="submit"]').first.click()
                    ui.get_by_role('button', name='Grant access').click(timeout=15000)
                    ui.wait_for_timeout(1500)
                    steps.append(ui.url)
                    steps.append((ui.text_content('body') or '').strip()[:200])
                except Exception as e:  # record, fall back below
                    steps.append(f'ui failed: {e}'.splitlines()[0])
                    ui.screenshot(path=str(SPIKES / 'nextcloud-loginflow-fail.png'))
                probes['loginflow.ui'] = {'steps': steps}
                ui.close()
                r = req('loginflow.poll-after', 'POST', flow['poll']['endpoint'],
                        headers={'Content-Type': 'application/x-www-form-urlencoded'},
                        body=f"token={flow['poll']['token']}", bodyMax=2000)
                if r.get('status') == 200:
                    got = json.loads(r['body'])
                    app_pw = got['appPassword']
                    SECRETS.append(app_pw)
                    probes['loginflow.poll-after']['body'] = {k: ('<secret>' if k == 'appPassword' else v)
                                                              for k, v in got.items()}
            # 1b. webapppassword's own popup: postMessage of a 24 h token to target-origin.
            wap = None
            ui = ctx.new_page()
            try:
                ui.goto(f'{nc}/login')
                ui.fill('input[name="user"]', user, timeout=8000)
                ui.fill('input[name="password"]', pw)
                ui.locator('button[type="submit"], input[type="submit"]').first.click()
                ui.wait_for_url('**/apps/**', timeout=15000)
            finally:
                ui.close()
            msg = page.evaluate('''nc => new Promise(resolve => {
                const t = setTimeout(() => resolve({timeout: true}), 20000);
                addEventListener('message', e => { clearTimeout(t);
                    resolve({origin: e.origin, data: e.data}); }, {once: true});
                window.open(nc + '/index.php/apps/webapppassword/?target-origin=' +
                            encodeURIComponent(location.origin), 'nc', 'popup');
            })''', nc)
            if isinstance(msg.get('data'), dict) and msg['data'].get('token'):
                wap = msg['data']['token']
                SECRETS.append(wap)
            probes['webapppassword.popup'] = {'origin': msg.get('origin'), 'timeout': msg.get('timeout'),
                                              'data': {k: ('<secret>' if k == 'token' else v)
                                                       for k, v in (msg.get('data') or {}).items()}}
            if not app_pw:
                probes['loginflow.fallback'] = 'using the webapppassword token'
                app_pw = wap or pw
            auth = basic(user, app_pw)
            dav = f'{nc}/remote.php/dav/files/{user}'

            # 2. Owner DAV with the app password.
            req('dav.mkcol-trove', 'MKCOL', f'{dav}/trove', headers={'Authorization': auth})
            req('dav.mkcol-published', 'MKCOL', f'{dav}/trove/published', headers={'Authorization': auth})
            body = '{"op":"link","url":"https://example.com/"}\n'
            sha = hashlib.sha256(body.encode()).hexdigest()
            req('dav.put', 'PUT', f'{dav}/trove/published/ops-a.jsonl', body=body,
                headers={'Authorization': auth, 'Content-Type': 'application/octet-stream',
                         'OC-Checksum': f'SHA256:{sha}'})
            propfind = ('<?xml version="1.0"?><d:propfind xmlns:d="DAV:" xmlns:oc="http://owncloud.org/ns">'
                        '<d:prop><d:getetag/><d:getcontentlength/><d:getlastmodified/><oc:fileid/>'
                        '<oc:checksums/><d:resourcetype/></d:prop></d:propfind>')
            req('dav.propfind', 'PROPFIND', f'{dav}/trove/published/', body=propfind, bodyMax=3000,
                headers={'Authorization': auth, 'Depth': '1', 'Content-Type': 'application/xml'})
            r = req('dav.get', 'GET', f'{dav}/trove/published/ops-a.jsonl', headers={'Authorization': auth})
            etag = r.get('headers', {}).get('etag')
            probes['dav.sha256-expected'] = sha
            req('dav.put-if-match-stale', 'PUT', f'{dav}/trove/published/ops-a.jsonl', body=body,
                headers={'Authorization': auth, 'If-Match': '"stale"'})
            if etag:
                req('dav.put-if-match-current', 'PUT', f'{dav}/trove/published/ops-a.jsonl', body=body,
                    headers={'Authorization': auth, 'If-Match': etag})
            req('dav.put-if-none-match', 'PUT', f'{dav}/trove/published/ops-a.jsonl', body=body,
                headers={'Authorization': auth, 'If-None-Match': '*'})
            req('dav.put-keepalive', 'PUT', f'{dav}/trove/published/ops-k.jsonl', body=body, keepalive=True,
                headers={'Authorization': auth, 'Content-Type': 'application/octet-stream'})
            req('dav.put-delete-me', 'PUT', f'{dav}/trove/published/gone.jsonl', body=body,
                headers={'Authorization': auth})
            req('dav.delete', 'DELETE', f'{dav}/trove/published/gone.jsonl', headers={'Authorization': auth})
            req('dav.get-missing', 'GET', f'{dav}/trove/published/gone.jsonl', headers={'Authorization': auth})
            req('dav.bad-auth', 'PROPFIND', f'{dav}/', headers={'Authorization': basic(user, 'wrong'),
                                                                  'Depth': '0'})

            # 3. OCS public share create.
            req('ocs.core-share-create', 'POST',
                f'{nc}/ocs/v2.php/apps/files_sharing/api/v1/shares?format=json',
                headers={'Authorization': auth, 'OCS-APIRequest': 'true',
                         'Content-Type': 'application/x-www-form-urlencoded'},
                body='path=/trove/published&shareType=3&permissions=1')
            r = req('ocs.share-create', 'POST',
                    f'{nc}/index.php/apps/webapppassword/api/v1/shares?format=json',
                    headers={'Authorization': auth, 'OCS-APIRequest': 'true',
                             'Content-Type': 'application/x-www-form-urlencoded'},
                    body='path=/trove/published&shareType=3&permissions=1', bodyMax=3000)
            token = None
            try:
                token = json.loads(r['body'])['ocs']['data']['token']
            except (KeyError, ValueError, TypeError):
                pass
            req('ocs.share-list', 'GET',
                f'{nc}/index.php/apps/webapppassword/api/v1/shares?format=json&path=/trove/published',
                headers={'Authorization': auth, 'OCS-APIRequest': 'true'}, bodyMax=300)

            # 4. Public reads by share token, no account.
            if token:
                probes['share.token'] = token
                tok = basic(token, '')
                req('public.webdav.propfind', 'PROPFIND', f'{nc}/public.php/webdav/', body=propfind,
                    bodyMax=3000, headers={'Authorization': tok, 'Depth': '1', 'Content-Type': 'application/xml'})
                req('public.webdav.get', 'GET', f'{nc}/public.php/webdav/ops-a.jsonl',
                    headers={'Authorization': tok})
                req('public.dav.propfind', 'PROPFIND', f'{nc}/public.php/dav/files/{token}/', body=propfind,
                    bodyMax=3000, headers={'Depth': '1', 'Content-Type': 'application/xml'})
                req('public.dav.get', 'GET', f'{nc}/public.php/dav/files/{token}/ops-a.jsonl')
                req('public.download', 'GET', f'{nc}/s/{token}/download?path=/&files=ops-a.jsonl')
                req('public.dav.put-refused', 'PUT', f'{nc}/public.php/dav/files/{token}/x.jsonl', body='x')

            # 5. A disallowed origin gets nothing.
            page.goto('http://localhost:8889/')
            req('other-origin.dav', 'PROPFIND', f'{dav}/', headers={'Authorization': auth, 'Depth': '0'})
            if token:
                req('other-origin.public', 'GET', f'{nc}/public.php/dav/files/{token}/ops-a.jsonl')

            # 6. Ambient session: log this browser into Nextcloud, then try cookies from the origin.
            for label, host in (('cross-site', nc), ('same-site', nc_same_site)):
                ui = ctx.new_page()
                try:
                    ui.goto(f'{host}/login')
                    ui.fill('input[name="user"]', user, timeout=8000)
                    ui.fill('input[name="password"]', pw)
                    ui.locator('button[type="submit"], input[type="submit"]').first.click()
                    ui.wait_for_url('**/apps/**', timeout=15000)
                    probes[f'cookie.{label}.login'] = 'ok'
                except Exception as e:
                    probes[f'cookie.{label}.login'] = f'failed: {e}'.splitlines()[0]
                ui.close()
                page.goto('http://localhost:8888/')
                req(f'cookie.{label}.dav-propfind', 'PROPFIND', f'{host}/remote.php/dav/files/{user}/',
                    headers={'Depth': '0'}, credentials='include')
                req(f'cookie.{label}.ocs-user', 'GET', f'{host}/ocs/v2.php/cloud/user?format=json',
                    headers={'OCS-APIRequest': 'true'}, credentials='include')
                req(f'cookie.{label}.dav-put', 'PUT', f'{host}/remote.php/dav/files/{user}/cookie.txt',
                    body='x', credentials='include')
            browser.close()
    finally:
        for s in servers:
            s.shutdown()

    # Raw preflights, as the server answers them (no browser).
    for name, url, hdrs in (('remote.php', f'{nc}/remote.php/dav/files/{user}/', 'authorization,depth'),
                            ('public.php/webdav', f'{nc}/public.php/webdav/', 'authorization,depth'),
                            ('public.php/dav', f'{nc}/public.php/dav/files/x/', 'depth'),
                            ('ocs-core', f'{nc}/ocs/v2.php/apps/files_sharing/api/v1/shares',
                             'authorization,ocs-apirequest'),
                            ('ocs-webapppassword', f'{nc}/index.php/apps/webapppassword/api/v1/shares',
                             'authorization,ocs-apirequest,content-type'),
                            ('login/v2', f'{nc}/index.php/login/v2', 'content-type')):
        out = subprocess.run(['curl', '-s', '-D', '-', '-o', '/dev/null', '-X', 'OPTIONS',
                              '-H', 'Origin: http://localhost:8888',
                              '-H', f'Access-Control-Request-Method: {"POST" if "ocs" in name or "login" in name else "PROPFIND"}',
                              '-H', f'Access-Control-Request-Headers: {hdrs}', url],
                             capture_output=True, text=True).stdout
        probes[f'preflight.{name}'] = [l for l in out.splitlines()
                                       if l.startswith('HTTP') or l.lower().startswith('access-control')]

    results['probes'] = probes
    results = scrub(results)
    SPIKES.mkdir(parents=True, exist_ok=True)
    out = SPIKES / f'nextcloud-cors-{results["date"]}.json'
    out.write_text(json.dumps(results, indent=1) + '\n')
    for name, r in results['probes'].items():
        if isinstance(r, dict) and ('status' in r or 'error' in r):
            acao = r.get('headers', {}).get('access-control-allow-origin', '')
            print(f"{name:32} {r.get('status', r.get('error', ''))!s:12} acao={acao}")
        else:
            print(f'{name:32} {json.dumps(r)[:150]}')
    print(f'wrote {out}')
    return 0


if __name__ == '__main__':
    sys.exit(main())
