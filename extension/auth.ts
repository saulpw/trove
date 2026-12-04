export const ORIGIN = 'https://goodlinks.pw';
const SCOPES = ['openid', 'email', 'https://www.googleapis.com/auth/drive.file', 'https://www.googleapis.com/auth/drive.appdata'];

export const ext: WebExt = typeof browser !== 'undefined' && browser ? browser : chrome;

export interface Session { token: string; expiresAt: number; email: string; scope: string }
export interface LogEntry { at: number; kind: string; ok: boolean; detail: string }

async function clientId(): Promise<string> {
  const res = await fetch(`${ORIGIN}/.netlify/functions/config`);
  if (!res.ok) throw new Error(`config HTTP ${res.status}`);
  const id = (await res.json()).googleClientId as string;
  if (!id) throw new Error('no googleClientId');
  return id;
}

/** Interactive: Google's window.  Silent: prompt=none for the remembered account, no window. */
export async function login(interactive: boolean): Promise<Session> {
  const prev = await session();
  const q = new URLSearchParams({
    client_id: await clientId(),
    response_type: 'token',
    redirect_uri: ext.identity.getRedirectURL(),
    scope: SCOPES.join(' '),
    include_granted_scopes: 'true',
  });
  if (!interactive) q.set('prompt', 'none');
  if (prev?.email) q.set('login_hint', prev.email);
  const back = new URL(await ext.identity.launchWebAuthFlow({ url: `https://accounts.google.com/o/oauth2/v2/auth?${q}`, interactive }));
  const p = new URLSearchParams(back.hash.slice(1) || back.search.slice(1));
  if (p.get('error')) throw new Error(p.get('error')!);
  const token = p.get('access_token');
  if (!token) throw new Error('no access_token');
  const info = await (await fetch('https://www.googleapis.com/oauth2/v3/userinfo', { headers: { Authorization: `Bearer ${token}` } })).json();
  const s: Session = { token, expiresAt: Date.now() + Number(p.get('expires_in') ?? 3600) * 1000, email: info.email ?? '', scope: p.get('scope') ?? '' };
  await ext.storage.local.set({ session: s });
  return s;
}

export async function session(): Promise<Session | null> {
  return ((await ext.storage.local.get('session')).session as Session | undefined) ?? null;
}

export async function log(kind: string, ok: boolean, detail: string): Promise<void> {
  const entries = ((await ext.storage.local.get('log')).log as LogEntry[] | undefined) ?? [];
  entries.unshift({ at: Date.now(), kind, ok, detail });
  await ext.storage.local.set({ log: entries.slice(0, 100) });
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
