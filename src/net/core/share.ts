/** `vocab`: the follower applies this source's aliases, not just sees them as suggestions. */
export type FollowTarget =
  | { kind: 'drive'; folderId: string; key?: string; vocab?: true }
  | { kind: 'url'; url: string; vocab?: true };

const DRIVE_RE = /^([A-Za-z0-9_-]{10,128})(?:\.([A-Za-z0-9_-]{43}))?$/;

function httpUrl(s: string): string | null {
  try {
    const u = new URL(s);
    return u.protocol === 'http:' || u.protocol === 'https:' ? u.toString() : null;
  } catch {
    return null;
  }
}

const DRIVE_FOLDER_RE = /^https:\/\/drive\.google\.com\/(?:drive\/(?:u\/\d+\/)?folders\/|open\?id=)([A-Za-z0-9_-]{10,128})(?:[/?&#]|$)/;

function fromValue(value: string): FollowTarget | null {
  const drive = DRIVE_FOLDER_RE.exec(value);
  if (drive) return { kind: 'drive', folderId: drive[1] };
  if (/^https?:/i.test(value)) {
    const url = httpUrl(value);
    return url ? { kind: 'url', url } : null;
  }
  const m = DRIVE_RE.exec(value);
  if (!m) return null;
  return m[2] ? { kind: 'drive', folderId: m[1], key: m[2] } : { kind: 'drive', folderId: m[1] };
}

function followParam(fragment: string): string | null {
  for (const part of fragment.split('&')) {
    if (!part.startsWith('follow=')) continue;
    try { return decodeURIComponent(part.slice('follow='.length)); } catch { return null; }
  }
  return null;
}

const withVocab = (t: FollowTarget | null, vocab: boolean): FollowTarget | null => (t && vocab ? { ...t, vocab: true } : t);

/** Accepts an app link, a `#follow=` fragment, a bare `<folderId>[.<key>]`, a Drive folder URL, or a plain http(s) URL. */
export function parseFollow(input: string): FollowTarget | null {
  const s = input.trim();
  const hash = s.indexOf('#');
  const fragment = hash >= 0 ? s.slice(hash + 1) : s.startsWith('follow=') ? s : null;
  if (fragment !== null) {
    const value = followParam(fragment);
    if (value !== null) return withVocab(fromValue(value), fragment.split('&').includes('vocab=1'));
  }
  return fromValue(s);
}

export function formatFollow(t: FollowTarget, appBase: string): string {
  const base = appBase.replace(/#.*$/, '');
  const value = t.kind === 'url' ? encodeURIComponent(t.url) : t.key ? `${t.folderId}.${t.key}` : t.folderId;
  return `${base}#follow=${value}${t.vocab ? '&vocab=1' : ''}`;
}

/** Stable identity of a source, without its key. */
export const sourceId = (t: FollowTarget): string => (t.kind === 'url' ? `url:${t.url}` : `drive:${t.folderId}`);
