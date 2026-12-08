import type { GisDeps, GoogleUser } from './backend/google';
import { NC_AUTH_KEY } from './backend/nextcloud';
import type { KV } from './own';

export const USER_KEY = 'trove-net-user';

/** trove.saul.pw's ratings were imported as votes into the signed-in account. */
export const IMPORTED_KEY = 'trove-net-ratings-imported';

/** Tabs of the app tell each other the owner's trove changed (the add popup's writes). */
export const CHANNEL = 'trove-net';

export const isFake = (search: string): boolean => new URLSearchParams(search).get('backend') === 'fake';

const FAKE_PREFIX = 'trove-net-fake:';

/** localStorage; under `?backend=fake` a prefixed view, so a demo link can't touch the real app's follows or ratings import. */
export function storage(search = ''): KV | null {
  let s: Storage | null;
  try { s = globalThis.localStorage ?? null; } catch { return null; }
  if (!s || !isFake(search)) return s;
  const real = s;
  return { getItem: k => real.getItem(FAKE_PREFIX + k), setItem: (k, v) => real.setItem(FAKE_PREFIX + k, v) };
}

/** The Google account remembered for silent sign-in, kept in `kv`. */
export function rememberedUser(kv: KV | null): Pick<GisDeps, 'user' | 'onUser' | 'tokenStore'> {
  let user: GoogleUser | null = null;
  try {
    const u = JSON.parse(kv?.getItem(USER_KEY) ?? 'null');
    if (u && typeof u.sub === 'string' && typeof u.email === 'string') user = u;
  } catch { /* none */ }
  let tokenStore: Storage | null = null;
  try { tokenStore = globalThis.sessionStorage ?? null; } catch { /* blocked */ }
  return {
    user,
    tokenStore,
    onUser: u => { try { kv?.setItem(USER_KEY, JSON.stringify(u)); } catch { /* storage blocked */ } },
  };
}

export const TAGS_KEY = 'trove-net-follow-tags';

/** The owner's own published folder, as a follow link: shown read-only while logged out. */
export const OWN_KEY = 'trove-net-own';

/** Where the owner's trove lives: Google Drive, or a Nextcloud reached by the webapppassword popup or a pasted app password. */
export type Provider = { kind: 'google' } | { kind: 'nc'; base: string; mode: 'popup' | 'pasted' };

export const PROVIDER_KEY = 'trove-net-provider';

export function rememberedProvider(kv: KV | null): Provider | null {
  try {
    const p = JSON.parse(kv?.getItem(PROVIDER_KEY) || 'null') as Provider | null;
    if (p?.kind === 'google') return { kind: 'google' };
    if (p?.kind === 'nc' && typeof p.base === 'string' && /^https?:\/\//.test(p.base) && (p.mode === 'popup' || p.mode === 'pasted')) return { kind: 'nc', base: p.base, mode: p.mode };
  } catch { /* none */ }
  return null;
}

export function rememberProvider(kv: KV | null, p: Provider): void {
  try { kv?.setItem(PROVIDER_KEY, JSON.stringify(p)); } catch { /* storage blocked */ }
}

const host = (base: string): string => { try { return new URL(base).host; } catch { return base; } };

/** The settings page's line on where the trove lives and as whom. */
export function providerLabel(p: Provider, who: string, expires?: number): string {
  if (p.kind === 'google') return `Google Drive as ${who}`;
  const at = `Nextcloud at ${host(p.base)} as ${who}`;
  if (p.mode === 'pasted') return `${at}, app password`;
  return `${at}, logged in through Nextcloud${expires ? ` until ${new Date(expires).toLocaleString()}` : ''}`;
}

/** Tags the owner and their follows use, left by the app for the add popup's autocomplete. */
export function rememberTags(kv: KV | null, tags: readonly string[]): void {
  try { kv?.setItem(TAGS_KEY, JSON.stringify(tags)); } catch { /* storage full or blocked */ }
}

export function rememberedTags(kv: KV | null): string[] {
  try {
    const raw = JSON.parse(kv?.getItem(TAGS_KEY) ?? '[]');
    return Array.isArray(raw) ? raw.filter((t): t is string => typeof t === 'string') : [];
  } catch {
    return [];
  }
}

/** Sign-out: what belongs to the account goes (the Nextcloud credentials too); the device ID and the signed-out follows stay. */
export function forgetAccount(kv: KV | null): void {
  for (const k of [USER_KEY, IMPORTED_KEY, TAGS_KEY, OWN_KEY, PROVIDER_KEY, NC_AUTH_KEY]) {
    try { kv?.setItem(k, ''); } catch { /* storage blocked */ }
  }
}

/** A flag cookie on the home domain, so `<name>.<home>` (same site, other origin) knows to offer save; no token, no email. */
export const LOGIN_COOKIE = 'trove_in';

export function markLogin(on: boolean, search = location.search): void {
  if (isFake(search)) return;
  const secure = location.protocol === 'https:' ? '; Secure' : '';
  document.cookie = `${LOGIN_COOKIE}=${on ? '1' : ''}; Domain=${location.hostname}; Path=/; Max-Age=${on ? 30 * 86400 : 0}; SameSite=Lax${secure}`;
}

export const loginMarked = (): boolean => document.cookie.split(/;\s*/).includes(`${LOGIN_COOKIE}=1`);
