import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DRIVE_APPDATA, DRIVE_FILE, fetchAppConfig, GisTokens, hasScopes, type GoogleUser } from '../../src/net/backend/google';
import { BackendError } from '../../src/net/backend/types';

const FULL = `openid email ${DRIVE_FILE} ${DRIVE_APPDATA}`;

interface Call { prompt?: string; hint?: string; scope: string }

/** GIS stub: popups pick `login`; silent requests (prompt '') answer for `silentLogin`, or fail when it is ''. */
function fakeGis(opts: { login?: string; silentLogin?: string; scope?: string; aud?: string } = {}) {
  const calls: Call[] = [];
  const { login = 'sam', silentLogin = login, scope = FULL, aud = 'gcid' } = opts;
  (globalThis as Record<string, unknown>).google = { accounts: { oauth2: { initTokenClient: (c: {
    prompt?: string; login_hint?: string; scope: string;
    callback: (r: object) => void; error_callback: (e: object) => void;
  }) => ({
    requestAccessToken() {
      calls.push({ prompt: c.prompt, hint: c.login_hint, scope: c.scope });
      const who = c.prompt === '' ? silentLogin : login;
      if (!who) return c.error_callback({ type: 'interaction_required' });
      c.callback({ access_token: `ya29.${who}`, expires_in: 3600, scope });
    },
  }) } } };
  const fetchFn = (async (_url: string, init: RequestInit) => {
    const who = new URLSearchParams(String(init.body)).get('access_token')!.replace('ya29.', '');
    return Response.json({ sub: `sub-${who}`, aud, email: `${who}@example.com`, email_verified: 'true' });
  }) as typeof fetch;
  return { calls, fetchFn };
}

function client(g: ReturnType<typeof fakeGis>, user: GoogleUser | null = null) {
  const clock = { t: 0 };
  const saved: (GoogleUser | null)[] = [];
  const tokens = new GisTokens({
    clientId: async () => 'gcid', fetch: g.fetchFn, now: () => clock.t, loadGis: async () => {},
    user, onUser: u => saved.push(u),
  });
  return { tokens, clock, saved };
}

test('popup sign-in asks for identity, drive.file, and drive.appdata, and reports the account', async () => {
  const g = fakeGis();
  const { tokens, saved } = client(g);
  assert.equal(await tokens.token(true), 'ya29.sam');
  assert.deepEqual(new Set(g.calls[0].scope.split(' ')), new Set(['openid', 'email', DRIVE_FILE, DRIVE_APPDATA]));
  assert.equal(g.calls[0].prompt, undefined);
  assert.deepEqual(saved, [{ sub: 'sub-sam', email: 'sam@example.com' }]);
});

test('a fresh token is reused; an expiring one renews silently with the remembered account as hint', async () => {
  const g = fakeGis();
  const { tokens, clock } = client(g, { sub: 'sub-sam', email: 'sam@example.com' });
  assert.equal(await tokens.token(), 'ya29.sam');
  assert.deepEqual(g.calls, [{ prompt: '', hint: 'sam@example.com', scope: g.calls[0].scope }]);
  clock.t += 3_600_000 - 61_000;
  await tokens.token();
  assert.equal(g.calls.length, 1);
  clock.t += 2_000;
  await tokens.token();
  assert.equal(g.calls.length, 2);
  tokens.drop();
  await tokens.token();
  assert.equal(g.calls.length, 3);
});

test('without a usable silent token: auth unless interactive, which falls back to the popup', async () => {
  const g = fakeGis({ silentLogin: '' });
  const { tokens } = client(g, { sub: 'sub-sam', email: 'sam@example.com' });
  await assert.rejects(tokens.token(), (e: BackendError) => e.code === 'auth');
  assert.equal(await tokens.token(true), 'ya29.sam');
  assert.deepEqual(g.calls.map(c => c.prompt), ['', '', undefined]);
  await assert.rejects(client(fakeGis()).tokens.token(), (e: BackendError) => e.code === 'auth', 'never signed in');
});

test('silent renewal answering for another account, a missing Drive scope, or another app is auth', async () => {
  const user = { sub: 'sub-sam', email: 'sam@example.com' };
  await assert.rejects(client(fakeGis({ silentLogin: 'kim' }), user).tokens.token(), /different account/);
  await assert.rejects(client(fakeGis({ scope: `openid email ${DRIVE_FILE}` })).tokens.token(true), /not granted/);
  await assert.rejects(client(fakeGis({ aud: 'other' })).tokens.token(true), /different app/);
  assert.equal(hasScopes(FULL), true);
  assert.equal(hasScopes(`${DRIVE_FILE}.readonly ${DRIVE_APPDATA}`), false);
});

test('fetchAppConfig reads the config function; a site without one is auth', async () => {
  const ok = (async () => Response.json({ driveKey: 'k', googleClientId: 'c' })) as unknown as typeof fetch;
  assert.deepEqual(await fetchAppConfig(ok), { driveKey: 'k', googleClientId: 'c' });
  const html = (async () => new Response('<html>', { headers: { 'content-type': 'text/html' } })) as unknown as typeof fetch;
  await assert.rejects(fetchAppConfig(html), (e: BackendError) => e.code === 'auth');
});
