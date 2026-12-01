/** Test-only page for `make test-real-drive`: the real Drive modules, with Google's sign-in popup replaced by tokens minted in Python. */
import { Archive } from '../../src/net/archive';
import { Cache, memoryStore } from '../../src/net/backend/cache';
import { DriveBackend } from '../../src/net/backend/drive';
import { DRIVE_APPDATA, GisTokens } from '../../src/net/backend/google';
import { memoryBudgetStore } from '../../src/net/backend/rate';
import { BackendError, sha256Hex } from '../../src/net/backend/types';
import { formatFollow, parseFollow, sourceId } from '../../src/net/core/share';
import { OwnTrove } from '../../src/net/own';
import { POLICY, SyncEngine } from '../../src/net/sync';

interface Minted { access_token: string; expires_in: number; scope: string }

interface Setup {
  account: string;
  clientId: string;
  driveKey: string;
  /** set when the account lacks drive.appdata: private state goes to this folder instead */
  privateFolder?: string;
}

declare global {
  interface Window {
    mintToken(account: string): Promise<Minted>;
    rd: typeof rd;
  }
}

let skewMs = 0;
const now = (): number => Date.now() + skewMs;

function fakeGis(account: string, standIn: boolean): void {
  (globalThis as unknown as { google: unknown }).google = {
    accounts: {
      oauth2: {
        initTokenClient(cfg: { callback(r: Partial<Minted>): void; error_callback(e: { type?: string }): void }) {
          return {
            requestAccessToken() {
              window.mintToken(account).then(
                t => cfg.callback(standIn ? { ...t, scope: `${t.scope} ${DRIVE_APPDATA}` } : t),
                () => cfg.error_callback({ type: 'mint_failed' }),
              );
            },
          };
        },
      },
    },
  };
}

const rd = {
  tokens: null as GisTokens | null,
  backend: null as DriveBackend | null,
  own: null as OwnTrove | null,
  engine: null as SyncEngine | null,
  archive: null as Archive | null,

  setup(s: Setup): void {
    fakeGis(s.account, !!s.privateFolder);
    rd.tokens = new GisTokens({ clientId: async () => s.clientId, loadGis: async () => {}, now });
    rd.backend = new DriveBackend({
      config: async () => ({ driveKey: s.driveKey, googleClientId: s.clientId }),
      tokens: rd.tokens,
      budgetStore: memoryBudgetStore(),
      ...(s.privateFolder ? { privateFolder: s.privateFolder } : {}),
      now,
    });
  },

  async open(): Promise<OwnTrove> {
    rd.own = await OwnTrove.open(rd.backend!.owner!, true, { now, debounceMs: 3_600_000 });
    return rd.own;
  },

  async startEngine(): Promise<SyncEngine> {
    rd.engine = new SyncEngine({ backend: rd.backend!, cache: new Cache(memoryStore()), policy: { ...POLICY, vanishAfterMs: 0 } });
    await rd.engine.start();
    return rd.engine;
  },

  newArchive(): Archive {
    rd.archive = new Archive(rd.backend!.owner!, rd.own!.device, now);
    return rd.archive;
  },

  skew(ms: number): void { skewMs = ms; },

  /** -> the error's code, or 'ok' */
  async code(p: Promise<unknown>): Promise<string> {
    try { await p; return 'ok'; } catch (e) { return e instanceof BackendError ? e.code : `throw: ${(e as Error).message}`; }
  },

  Archive, BackendError, Cache, OwnTrove, SyncEngine, formatFollow, memoryStore, parseFollow, sha256Hex, sourceId,
};

window.rd = rd;
document.documentElement.dataset.ready = '1';
