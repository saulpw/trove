import type { FollowTarget } from '../core/share';
import type { KV } from '../own';
import { providerLabel, rememberedProvider, rememberProvider, type Provider } from '../session';
import { DriveBackend } from './drive';
import { demoBackend } from './fake';
import { fetchAppConfig, GisTokens, type AppConfig, type GisDeps } from './google';
import { NextcloudBackend, PastedAuth, PopupAuth } from './nextcloud';
import { PlainUrlBackend } from './plainurl';
import { BackendError, type Backend, type Bytes, type FileMeta, type Owner } from './types';
import { isFake, storage } from '../session';

export interface RoutedParts { drive: DriveBackend; plain: PlainUrlBackend; nc?: NextcloudBackend; tokens?: GisTokens }

/** Drive folders through Drive, Nextcloud shares through public DAV, plain URLs through fetch; the owner is the chosen provider's, Drive's by default. */
export class RoutedBackend implements Backend {
  readonly drive: DriveBackend;
  readonly plain: PlainUrlBackend;
  /** public-share reads; the owner's Nextcloud, when chosen, is `ncOwner` */
  readonly nc: NextcloudBackend;
  ncOwner: NextcloudBackend | null = null;
  private tokens?: GisTokens;

  constructor(parts: RoutedParts) {
    this.drive = parts.drive;
    this.plain = parts.plain;
    this.nc = parts.nc ?? new NextcloudBackend();
    this.tokens = parts.tokens;
  }

  get owner(): Owner | null { return this.ncOwner?.owner ?? this.drive.owner; }

  /** Whose storage the owner's trove is in. */
  get provider(): Provider {
    const nc = this.ncOwner;
    return nc?.deps.base ? { kind: 'nc', base: nc.deps.base, mode: nc.deps.auth instanceof PastedAuth ? 'pasted' : 'popup' } : { kind: 'google' };
  }

  /** The owner's trove moves to this Nextcloud (null: back to Drive); readers are untouched. */
  useNextcloud(nc: NextcloudBackend | null): void { this.ncOwner = nc; }

  warm(): void { if (!this.ncOwner) this.tokens?.warm(); }

  signOut(): void {
    this.ncOwner?.signOut();
    this.tokens?.signOut();
  }

  private pick(src: FollowTarget): Backend { return src.kind === 'url' ? this.plain : src.kind === 'nc' ? this.nc : this.drive; }

  listSource(src: FollowTarget): Promise<FileMeta[]> { return this.pick(src).listSource(src); }
  readFile(src: FollowTarget, file: FileMeta): Promise<Bytes> { return this.pick(src).readFile(src, file); }
}

export { isFake };

type NcProvider = Extract<Provider, { kind: 'nc' }>;
type NcDeps = ConstructorParameters<typeof PopupAuth>[2] & ConstructorParameters<typeof PastedAuth>[2];

const memoryKV = (): KV => { const m = new Map<string, string>(); return { getItem: k => m.get(k) ?? null, setItem: (k, v) => { m.set(k, v); } }; };

/** The owner's Nextcloud for a chosen login method; its stored credentials, if any, come back with it. */
export function nextcloudFor(p: NcProvider, kv: KV | null, deps: NcDeps = {}): NextcloudBackend {
  const store = kv ?? memoryKV();
  const auth = p.mode === 'popup' ? new PopupAuth(p.base, store, deps) : new PastedAuth(p.base, store, deps);
  return new NextcloudBackend({ ...deps, base: p.base, auth });
}

/**
 * From a click: sign in to a Nextcloud and make it the owner.  The popup opens before anything awaits, so call it
 * straight from the handler.  The current Nextcloud is reused when it is the same server and method, so a stalled
 * trove takes a re-entered app password.
 */
export async function loginNextcloud(b: RoutedBackend, kv: KV | null, p: NcProvider, pasted?: { loginName: string; password: string }, deps: NcDeps = {}): Promise<void> {
  const have = b.ncOwner;
  const same = have && b.provider.kind === 'nc' && b.provider.base === p.base && b.provider.mode === p.mode;
  const nc = same ? have : nextcloudFor(p, kv, deps);
  const auth = nc.deps.auth!;
  if (auth instanceof PastedAuth) {
    if (!pasted) throw new BackendError('auth', 'an app password is needed');
    await auth.login(pasted.loginName, pasted.password);
  } else {
    await auth.renew();
  }
  b.useNextcloud(nc);
  rememberProvider(kv, p);
}

/** Back to Drive as the owner; any Nextcloud login is dropped. */
export function useGoogle(b: RoutedBackend, kv: KV | null): void {
  b.ncOwner?.signOut();
  b.useNextcloud(null);
  rememberProvider(kv, { kind: 'google' });
}

/** The settings page's line on where the trove lives and as whom; '' off the routed backend (the demo). */
export function loginLine(b: Backend, email: string): string {
  if (!(b instanceof RoutedBackend)) return '';
  const p = b.provider;
  const auth = b.ncOwner?.deps.auth as PopupAuth | PastedAuth | undefined;
  return p.kind === 'nc' && auth ? providerLabel(p, auth.user?.loginName ?? email, auth.expires) : providerLabel({ kind: 'google' }, email);
}

/** `?backend=fake` runs the app on the in-memory demo (kept in `kv` when given); otherwise Google config comes from the site's function, and a remembered Nextcloud login is the owner. */
export async function createBackend(search: string, gis: Omit<GisDeps, 'clientId'> = {}, kv?: KV | null): Promise<Backend> {
  if (isFake(search)) return demoBackend(kv);
  let cfg: Promise<AppConfig> | null = null;
  const config = () => (cfg ??= fetchAppConfig().catch(e => { cfg = null; throw e; }));
  const tokens = new GisTokens({ ...gis, clientId: async () => (await config()).googleClientId });
  const routed = new RoutedBackend({ drive: new DriveBackend({ config, tokens, budgetStore: storage() ?? undefined }), plain: new PlainUrlBackend(), tokens });
  const p = rememberedProvider(kv ?? null);
  if (p?.kind === 'nc') routed.useNextcloud(nextcloudFor(p, kv ?? null));
  return routed;
}
