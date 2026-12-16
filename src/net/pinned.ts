import type { FollowTarget } from './core/share';

/** `<name>.goodlinks.pw` -> the linkset it shows: a URL, or a path on the same site.  Saul's comes straight from the links branch, so it needs no rebuild. */
export const PINNED: Readonly<Record<string, string>> = { saul: 'https://raw.githubusercontent.com/saulpw/trove/links/trove.jsonl' };

export interface Pinned { url: string; target: FollowTarget; home: string }

/** A pinned subdomain shows one linkset, read-only; saves go to the home site's /_submit, so only it needs a Google login. */
export function pinnedSite(origin: string): Pinned | null {
  const u = new URL(origin);
  const [name, ...rest] = u.hostname.split('.');
  const path = rest.length >= 2 && Object.prototype.hasOwnProperty.call(PINNED, name) ? PINNED[name] : undefined;
  if (!path) return null;
  const url = new URL(path, u.origin).href;
  return { url, target: { kind: 'url', url }, home: `${u.protocol}//${rest.join('.')}${u.port ? `:${u.port}` : ''}` };
}

/** A fetch whose first request for `url` is already under way, so the download overlaps the app's setup. */
export function earlyFetch(url: string): typeof fetch {
  let early: Promise<Response> | null = fetch(url, { credentials: 'omit', cache: 'no-cache' });
  return (input, init) => {
    if (!early || input !== url) return fetch(input, init);
    const r = early;
    early = null;
    return r;
  };
}
