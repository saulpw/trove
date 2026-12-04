import type { GoogleUser, TokenSource } from '../src/net/backend/google';
import { BackendError } from '../src/net/backend/types';

export const ORIGIN = 'https://goodlinks.pw';
const SCOPES = ['openid', 'email', 'https://www.googleapis.com/auth/drive.file', 'https://www.googleapis.com/auth/drive.appdata'];
const FRESH_MS = 60_000;

export const ext: WebExt = typeof browser !== 'undefined' && browser ? browser : chrome;

export interface Session { token: string; expiresAt: number; email: string; sub: string; scope: string }
export interface LogEntry { at: number; kind: string; ok: boolean; detail: string }

/** The site's config function, by absolute URL: an extension has no origin of its own to resolve it against. */
export const siteFetch: typeof fetch = (input, init) => fetch(typeof input === 'string' && input.startsWith('/') ? ORIGIN + input : input, init);

async function clientId(): Promise<string> {
  const res = await siteFetch('/.netlify/functions/config');
  if (!res.ok) throw new Error(`config HTTP ${res.status}`);
  const id = (await res.json()).googleClientId as string;
  if (!id) throw new Error('no googleClientId');
  return id;
}

export async function session(): Promise<Session | null> {
  return ((await ext.storage.local.get('session')).session as Session | undefined) ?? null;
}

/** Interactive: Google's window.  Silent: prompt=none for the remembered account, no window. */
export async function login(interactive: boolean, hint = ''): Promise<Session> {
  const prev = await session();
  const q = new URLSearchParams({
    client_id: await clientId(),
    response_type: 'token',
    redirect_uri: ext.identity.getRedirectURL(),
    scope: SCOPES.join(' '),
    include_granted_scopes: 'true',
  });
  if (!interactive) q.set('prompt', 'none');
  const email = prev?.email || hint;
  if (email) q.set('login_hint', email);
  const back = new URL(await ext.identity.launchWebAuthFlow({ url: `https://accounts.google.com/o/oauth2/v2/auth?${q}`, interactive }));
  const p = new URLSearchParams(back.hash.slice(1) || back.search.slice(1));
  if (p.get('error')) throw new BackendError('auth', p.get('error')!);
  const token = p.get('access_token');
  if (!token) throw new BackendError('auth', 'no access_token');
  const info = await (await fetch('https://www.googleapis.com/oauth2/v3/userinfo', { headers: { Authorization: `Bearer ${token}` } })).json();
  if (prev?.sub && info.sub !== prev.sub) throw new BackendError('auth', `Google answered for ${info.email}, not ${prev.email}`);
  const s: Session = { token, expiresAt: Date.now() + Number(p.get('expires_in') ?? 3600) * 1000, email: info.email ?? '', sub: info.sub ?? '', scope: p.get('scope') ?? '' };
  await ext.storage.local.set({ session: s });
  return s;
}

let logged: Promise<void> = Promise.resolve();

/** One write at a time: two overlapping read-modify-writes would drop an entry. */
export function log(kind: string, ok: boolean, detail: string): Promise<void> {
  const at = Date.now();
  logged = logged.catch(() => {}).then(async () => {
    const entries = ((await ext.storage.local.get('log')).log as LogEntry[] | undefined) ?? [];
    entries.unshift({ at, kind, ok, detail });
    await ext.storage.local.set({ log: entries.slice(0, 100) });
  });
  return logged;
}

/** The Drive token for `DriveOwner`: the stored one while fresh, else silent renewal, else (interactive) Google's window. */
export class ExtTokens implements TokenSource {
  user: GoogleUser | null = null;
  private s: Session | null = null;
  hint = '';
  /** called before Google's window opens: the panel says what it waits on */
  onInteractive: (() => void) | null = null;

  async load(): Promise<void> {
    this.s = await session();
    this.user = this.s ? { sub: this.s.sub, email: this.s.email } : null;
  }

  private use(s: Session): string {
    this.s = s;
    this.user = { sub: s.sub, email: s.email };
    return s.token;
  }

  cached(): string | null {
    return this.s && this.s.expiresAt - FRESH_MS > Date.now() ? this.s.token : null;
  }

  async token(interactive = false): Promise<string> {
    const t = this.cached();
    if (t) return t;
    try {
      return this.use(await login(false, this.hint));
    } catch (e) {
      if (!interactive) throw e;
      return this.renew();
    }
  }

  async renew(): Promise<string> {
    this.onInteractive?.();
    return this.use(await login(true, this.hint));
  }

  drop(): void { if (this.s) this.s = { ...this.s, expiresAt: 0 }; }
}

/** The trove folder the site made, and the app-data files: proves drive.file and drive.appdata reach them. */
export async function checkDrive(token: string): Promise<string> {
  const get = async (q: string) => {
    const res = await fetch(`https://www.googleapis.com/drive/v3/files?${q}`, { headers: { Authorization: `Bearer ${token}` } });
    if (!res.ok) throw new Error(`Drive HTTP ${res.status}`);
    return (await res.json()).files as { name: string }[];
  };
  const pub = await get(new URLSearchParams({ q: "mimeType='application/vnd.google-apps.folder' and trashed=false", fields: 'files(name)', pageSize: '20' }).toString());
  const priv = await get(new URLSearchParams({ spaces: 'appDataFolder', fields: 'files(name)', pageSize: '20' }).toString());
  return `folders: ${pub.map(f => f.name).join(', ') || 'none'}; app data files: ${priv.length}`;
}
