import { BackendError } from './types';

export const DRIVE_FILE = 'https://www.googleapis.com/auth/drive.file';
export const DRIVE_APPDATA = 'https://www.googleapis.com/auth/drive.appdata';
export const SCOPES = ['openid', 'email', DRIVE_FILE, DRIVE_APPDATA];
const TOKENINFO = 'https://oauth2.googleapis.com/tokeninfo';
const GIS_SRC = 'https://accounts.google.com/gsi/client';
const CONFIG_URL = '/.netlify/functions/config';
const MARGIN_MS = 60_000;

export interface AppConfig { driveKey: string; googleClientId: string }

/** The deployment's public Google config, served by a function so the bundle carries no IDs. */
export async function fetchAppConfig(fetchFn: typeof fetch = fetch): Promise<AppConfig> {
  const res = await fetchFn(CONFIG_URL).catch(() => null);
  if (!res?.ok || !(res.headers.get('content-type') ?? '').includes('json')) {
    throw new BackendError('auth', 'this site has no Google config function');
  }
  const cfg = await res.json() as Partial<AppConfig>;
  return { driveKey: cfg.driveKey ?? '', googleClientId: cfg.googleClientId ?? '' };
}

export const hasScopes = (scope: string | undefined): boolean => {
  const got = new Set((scope ?? '').split(/\s+/));
  return got.has(DRIVE_FILE) && got.has(DRIVE_APPDATA);
};

export interface GoogleUser { sub: string; email: string }

export interface TokenSource {
  /** A Drive token; silently when not `interactive`, else by a popup (call it from a click). */
  token(interactive?: boolean): Promise<string>;
  /** Drive answered 401: forget the token so the next call renews it. */
  drop(): void;
  readonly user: GoogleUser | null;
}

interface TokenResponse { access_token?: string; expires_in?: number | string; scope?: string; error?: string; error_description?: string }
interface TokenClientConfig {
  client_id: string;
  scope: string;
  include_granted_scopes: boolean;
  prompt?: string;
  login_hint?: string;
  callback: (r: TokenResponse) => void;
  error_callback: (e: { type?: string }) => void;
}
interface Gis { accounts: { oauth2: { initTokenClient(c: TokenClientConfig): { requestAccessToken(): void } } } }

function loadGisScript(): Promise<void> {
  return new Promise((resolve, reject) => {
    const s = document.createElement('script');
    s.src = GIS_SRC;
    s.onload = () => resolve();
    s.onerror = () => reject(new BackendError('network', 'could not load Google sign-in'));
    document.head.append(s);
  });
}

function gisError(e: { type?: string }): BackendError {
  const msg = e.type === 'popup_closed' ? 'the Google window closed before sign-in finished'
    : e.type === 'popup_failed_to_open' ? 'the Google window was blocked; allow pop-ups for this site and try again'
      : `Google sign-in ${e.type ?? 'failed'}`;
  return new BackendError('auth', msg, { reason: e.type });
}

export interface GisDeps {
  clientId: () => Promise<string>;
  fetch?: typeof fetch;
  now?: () => number;
  loadGis?: () => Promise<void>;
  /** the account remembered from an earlier visit, for silent renewal */
  user?: GoogleUser | null;
  onUser?: (u: GoogleUser | null) => void;
}

/** Google Identity Services token client: token in memory only, silent renewal by `login_hint`, popup fallback. */
export class GisTokens implements TokenSource {
  user: GoogleUser | null;
  private tok: { accessToken: string; expiresAt: number } | null = null;
  private signingIn: Promise<GoogleUser> | null = null;
  private gis: Promise<void> | null = null;
  private fetch: typeof fetch;
  private now: () => number;

  constructor(private deps: GisDeps) {
    this.user = deps.user ?? null;
    this.fetch = deps.fetch ?? ((...a) => fetch(...a));
    this.now = deps.now ?? Date.now;
  }

  private ready(): Promise<[string, void]> {
    this.gis ??= (this.deps.loadGis ?? loadGisScript)().catch(e => { this.gis = null; throw e; });
    return Promise.all([this.deps.clientId(), this.gis]);
  }

  /** Fetch the client ID and GIS ahead, so a later click's popup opens inside its activation. */
  warm(): void { this.ready().catch(() => {}); }

  private async request(prompt: string | undefined, hint: string): Promise<{ t: TokenResponse; info: Record<string, string> }> {
    const [id] = await this.ready();
    const gis = (globalThis as unknown as { google: Gis }).google;
    const t = await new Promise<TokenResponse>((resolve, reject) => {
      gis.accounts.oauth2.initTokenClient({
        client_id: id,
        scope: SCOPES.join(' '),
        include_granted_scopes: true,
        ...(prompt === undefined ? {} : { prompt }),
        ...(hint ? { login_hint: hint } : {}),
        callback: r => r.access_token ? resolve(r)
          : reject(new BackendError('auth', r.error_description || r.error || 'no Google token')),
        error_callback: e => reject(gisError(e)),
      }).requestAccessToken();
    });
    const res = await this.fetch(TOKENINFO, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ access_token: t.access_token! }),
    });
    if (!res.ok) throw new BackendError('auth', `Google tokeninfo HTTP ${res.status}`, { status: res.status });
    const info = await res.json() as Record<string, string>;
    if (!info.sub || (info.aud !== id && info.azp !== id)) throw new BackendError('auth', 'Google answered for a different app or account');
    if (!hasScopes(t.scope)) throw new BackendError('auth', 'Google Drive access was not granted');
    this.tok = { accessToken: t.access_token!, expiresAt: this.now() + (Number(t.expires_in) || 3600) * 1000 };
    return { t, info };
  }

  private fresh(): string | null {
    return this.tok && this.tok.expiresAt - MARGIN_MS > this.now() ? this.tok.accessToken : null;
  }

  signIn(hint = ''): Promise<GoogleUser> {
    this.signingIn ??= (async () => {
      const { info } = await this.request(undefined, hint);
      const user = { sub: info.sub, email: String(info.email_verified) === 'true' ? info.email ?? '' : '' };
      this.user = user;
      this.deps.onUser?.(user);
      return user;
    })().finally(() => { this.signingIn = null; });
    return this.signingIn;
  }

  private async silent(): Promise<string> {
    const user = this.user!;
    const { info } = await this.request('', user.email);
    if (info.sub !== user.sub) {
      this.tok = null;
      throw new BackendError('auth', 'Google answered for a different account');
    }
    return this.tok!.accessToken;
  }

  /** Interactive: the popup at once, as a silent request first would spend the click's activation. */
  async token(interactive = false): Promise<string> {
    const t = this.fresh();
    if (t) return t;
    if (interactive) {
      await this.signIn();
      return this.fresh() ?? Promise.reject(new BackendError('auth', 'Google Drive access was not granted'));
    }
    if (!this.user || this.signingIn) throw new BackendError('auth', 'Google sign-in needed');
    return this.silent();
  }

  drop(): void { this.tok = null; }

  signOut(): void {
    this.tok = null;
    this.user = null;
    this.deps.onUser?.(null);
  }
}
