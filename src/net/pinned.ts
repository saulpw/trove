import type { FollowTarget } from './core/share';

/** `<name>.goodlinks.pw` -> the linkset it shows, a path on the same site. */
export const PINNED: Readonly<Record<string, string>> = { saul: '/trove.jsonl' };

export interface Pinned { target: FollowTarget; home: string }

/** A pinned subdomain shows one linkset, read-only; saves go to the home site's /_submit, so only it needs a Google login. */
export function pinnedSite(origin: string): Pinned | null {
  const u = new URL(origin);
  const [name, ...rest] = u.hostname.split('.');
  const path = rest.length >= 2 && Object.prototype.hasOwnProperty.call(PINNED, name) ? PINNED[name] : undefined;
  if (!path) return null;
  return { target: { kind: 'url', url: `${u.origin}${path}` }, home: `${u.protocol}//${rest.join('.')}${u.port ? `:${u.port}` : ''}` };
}
