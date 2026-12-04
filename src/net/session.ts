import type { GisDeps, GoogleUser } from './backend/google';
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
export function rememberedUser(kv: KV | null): Pick<GisDeps, 'user' | 'onUser'> {
  let user: GoogleUser | null = null;
  try {
    const u = JSON.parse(kv?.getItem(USER_KEY) ?? 'null');
    if (u && typeof u.sub === 'string' && typeof u.email === 'string') user = u;
  } catch { /* none */ }
  return {
    user,
    onUser: u => { try { kv?.setItem(USER_KEY, JSON.stringify(u)); } catch { /* storage blocked */ } },
  };
}

export const TAGS_KEY = 'trove-net-follow-tags';

/** The owner's own published folder, as a follow link: shown read-only while logged out. */
export const OWN_KEY = 'trove-net-own';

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

/** Sign-out: what belongs to the account goes; the device ID and the signed-out follows stay. */
export function forgetAccount(kv: KV | null): void {
  for (const k of [USER_KEY, IMPORTED_KEY, TAGS_KEY, OWN_KEY]) {
    try { kv?.setItem(k, ''); } catch { /* storage blocked */ }
  }
}
