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

/** Google's consent-screen line for each Drive scope, and what trove keeps with it. */
const BOXES: [scope: string, box: string, use: string][] = [
  [DRIVE_FILE, 'See, edit, create, and delete only the specific Google Drive files you use with this app', 'your published trove'],
  [DRIVE_APPDATA, 'See, create, and delete its own configuration data in your Google Drive', 'your follows and settings'],
];

const missingBoxes = (scope: string | undefined): typeof BOXES => {
  const got = new Set((scope ?? '').split(/\s+/));
  return BOXES.filter(([s]) => !got.has(s));
};

export const hasScopes = (scope: string | undefined): boolean => !missingBoxes(scope).length;

function notGranted(missing: typeof BOXES): BackendError {
  const boxes = missing.map(([, box, use]) => `"${box}" (for ${use})`).join(' and ');
  return new BackendError('auth', `Google Drive access was not granted: ${missing.length > 1 ? 'the boxes' : 'the box'} ${boxes} ` +
    `${missing.length > 1 ? 'were' : 'was'} left unticked.  Try again and tick ${missing.length > 1 ? 'them' : 'it'}.`, { reason: 'scope' });
}

export interface GoogleUser { sub: string; email: string }

export interface TokenSource {
  /** A Drive token; silently when not `interactive`, else by a popup (call it from a click). */
  token(interactive?: boolean): Promise<string>;
  /** From a click: a popup for the remembered account; another account is refused. */
  renew(): Promise<string>;
  /** Drive answered 401: forget the token so the next call renews it. */
  drop(): void;
  /** The token in hand, if still fresh; no renewal. */
  cached?(): string | null;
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

const verifiedEmail = (info: Record<string, string>): string => (String(info.email_verified) === 'true' ? info.email ?? '' : '');

export interface GisDeps {
  clientId: () => Promise<string>;
  fetch?: typeof fetch;
  now?: () => number;
  loadGis?: () => Promise<void>;
  /** the account remembered from an earlier visit, for silent renewal */
  user?: GoogleUser | null;
  onUser?: (u: GoogleUser | null) => void;
  /** where the token outlives a reload (the tab's sessionStorage); without one it is in memory only */
  tokenStore?: { getItem(k: string): string | null; setItem(k: string, v: string): void } | null;
  /** each stage of getting a token, for the status bar */
  onStep?: (msg: string) => void;
}

export const TOKEN_KEY = 'trove-net-google-token';
type Held = { accessToken: string; expiresAt: number; sub: string };

/** Google Identity Services token client: the token in memory and the tab's sessionStorage (so a reload keeps it), silent renewal by `login_hint`, popup fallback. */
export class GisTokens implements TokenSource {
  user: GoogleUser | null;
  private tok: Held | null = null;
  private signingIn: Promise<GoogleUser> | null = null;
  /** the account that last left a Drive box unticked: the retry popup goes straight back to it */
  private scopeHint = '';
  private gis: Promise<void> | null = null;
  private fetch: typeof fetch;
  private now: () => number;

  constructor(private deps: GisDeps) {
    this.user = deps.user ?? null;
    this.fetch = deps.fetch ?? ((...a) => fetch(...a));
    this.now = deps.now ?? Date.now;
    try {
      const held = JSON.parse(deps.tokenStore?.getItem(TOKEN_KEY) || 'null') as Held | null;
      if (held && typeof held.accessToken === 'string' && held.sub === this.user?.sub) this.tok = held;
    } catch { /* none, or storage blocked */ }
  }

  private step(msg: string): void { this.deps.onStep?.(msg); }

  private hold(tok: Held | null): void {
    this.tok = tok;
    try { this.deps.tokenStore?.setItem(TOKEN_KEY, tok ? JSON.stringify(tok) : ''); } catch { /* storage blocked */ }
  }

  private ready(): Promise<[string, void]> {
    this.gis ??= (this.deps.loadGis ?? loadGisScript)().catch(e => { this.gis = null; throw e; });
    return Promise.all([this.deps.clientId(), this.gis]);
  }

  /** Fetch the client ID and GIS ahead, so a later click's popup opens inside its activation. */
  warm(): void { this.ready().catch(() => {}); }

  private async request(prompt: string | undefined, hint: string): Promise<{ t: TokenResponse; info: Record<string, string> }> {
    this.step('loading Google sign-in');
    const [id] = await this.ready();
    this.step(prompt === '' ? 'asking Google for a token in the background' : 'waiting for the Google window');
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
    this.step('checking the token with Google');
    const res = await this.fetch(TOKENINFO, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ access_token: t.access_token! }),
    });
    if (!res.ok) throw new BackendError('auth', `Google tokeninfo HTTP ${res.status}`, { status: res.status });
    const info = await res.json() as Record<string, string>;
    if (!info.sub || (info.aud !== id && info.azp !== id)) throw new BackendError('auth', 'Google answered for a different app or account');
    const missing = missingBoxes(t.scope);
    if (missing.length) {
      this.scopeHint = verifiedEmail(info);
      throw notGranted(missing);
    }
    this.scopeHint = '';
    this.hold({ accessToken: t.access_token!, expiresAt: this.now() + (Number(t.expires_in) || 3600) * 1000, sub: info.sub });
    return { t, info };
  }

  private fresh(): string | null {
    return this.tok && this.tok.expiresAt - MARGIN_MS > this.now() ? this.tok.accessToken : null;
  }

  /** `sub`: the account the popup must answer for, or nothing changes. */
  signIn(hint = '', sub = ''): Promise<GoogleUser> {
    this.signingIn ??= (async () => {
      const { info } = await this.request(undefined, hint || this.scopeHint);
      if (sub && info.sub !== sub) {
        this.hold(null);
        throw new BackendError('auth', 'Google answered for a different account than the one signed in here.  Sign out to switch accounts.');
      }
      const user = { sub: info.sub, email: verifiedEmail(info) };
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
      this.hold(null);
      throw new BackendError('auth', 'Google answered for a different account');
    }
    return this.tok!.accessToken;
  }

  /** Interactive: the popup at once, as a silent request first would spend the click's activation. */
  async token(interactive = false): Promise<string> {
    const t = this.fresh();
    if (t) return t;
    if (this.tok) this.step('the saved token expired');
    if (interactive) {
      await this.signIn();
      return this.fresh() ?? Promise.reject(new BackendError('auth', 'Google Drive access was not granted'));
    }
    if (!this.user || this.signingIn) throw new BackendError('auth', 'Google sign-in needed');
    return this.silent();
  }

  async renew(): Promise<string> {
    await this.signIn(this.user?.email ?? '', this.user?.sub ?? '');
    return this.fresh() ?? Promise.reject(new BackendError('auth', 'Google Drive access was not granted'));
  }

  drop(): void { this.hold(null); }

  cached(): string | null { return this.fresh(); }

  signOut(): void {
    this.hold(null);
    this.user = null;
    this.deps.onUser?.(null);
  }
}
