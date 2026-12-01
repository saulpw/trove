import type { GisDeps, GoogleUser } from './backend/google';
import type { KV } from './own';

const USER_KEY = 'trove-net-user';

/** Tabs of the app tell each other the owner's trove changed (the add popup's writes). */
export const CHANNEL = 'trove-net';

export function storage(): KV | null {
  try { return globalThis.localStorage ?? null; } catch { return null; }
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
