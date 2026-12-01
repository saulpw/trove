import type { GisDeps, GoogleUser } from './backend/google';
import type { KV } from './own';

const USER_KEY = 'trove-net-user';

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

const FOLLOW_TAGS_KEY = 'trove-net-follow-tags';

/** Tags the owner's follows use, left by the app for the add popup's autocomplete. */
export function rememberFollowTags(kv: KV | null, tags: readonly string[]): void {
  try { kv?.setItem(FOLLOW_TAGS_KEY, JSON.stringify(tags)); } catch { /* storage full or blocked */ }
}

export function followTags(kv: KV | null): string[] {
  try {
    const raw = JSON.parse(kv?.getItem(FOLLOW_TAGS_KEY) ?? '[]');
    return Array.isArray(raw) ? raw.filter((t): t is string => typeof t === 'string') : [];
  } catch {
    return [];
  }
}
