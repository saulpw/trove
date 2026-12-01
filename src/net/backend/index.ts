import type { FollowTarget } from '../core/share';
import { DriveBackend } from './drive';
import { demoBackend } from './fake';
import { fetchAppConfig, GisTokens, type AppConfig, type GisDeps } from './google';
import { PlainUrlBackend } from './plainurl';
import type { Backend, Bytes, FileMeta, Owner } from './types';

/** Drive folders through Drive, plain URLs through fetch; the owner is Drive's. */
export class RoutedBackend implements Backend {
  readonly owner: Owner | null;

  constructor(readonly drive: DriveBackend, readonly plain: PlainUrlBackend) {
    this.owner = drive.owner;
  }

  private pick(src: FollowTarget): Backend { return src.kind === 'url' ? this.plain : this.drive; }

  listSource(src: FollowTarget): Promise<FileMeta[]> { return this.pick(src).listSource(src); }
  readFile(src: FollowTarget, file: FileMeta): Promise<Bytes> { return this.pick(src).readFile(src, file); }
}

/** `?backend=fake` runs the app on the in-memory demo; otherwise Google config comes from the site's function. */
export async function createBackend(search: string, gis: Omit<GisDeps, 'clientId'> = {}): Promise<Backend> {
  if (new URLSearchParams(search).get('backend') === 'fake') return demoBackend();
  let cfg: Promise<AppConfig> | null = null;
  const config = () => (cfg ??= fetchAppConfig().catch(e => { cfg = null; throw e; }));
  const tokens = new GisTokens({ ...gis, clientId: async () => (await config()).googleClientId });
  return new RoutedBackend(new DriveBackend({ config, tokens }), new PlainUrlBackend());
}
