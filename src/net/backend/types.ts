import { drain } from '../core/codec';
import type { FollowTarget } from '../core/share';

export type Bytes = Uint8Array<ArrayBuffer>;

export type FileKind = 'ops' | 'snapshot' | 'other';

/** One file in a source.  Published files are never rewritten, so `id` names fixed bytes. */
export interface FileMeta {
  id: string;
  name: string;
  kind: FileKind;
  size: number;
  /** hex; absent when the backend can't say */
  sha256?: string;
  /** ms since epoch */
  modified: number;
}

export interface Reader {
  listSource(src: FollowTarget): Promise<FileMeta[]>;
  readFile(src: FollowTarget, file: FileMeta): Promise<Bytes>;
}

/** `target` is how followers reach the published folder when it isn't a Drive folder ID. */
export interface Account { email: string; folderId: string; target?: FollowTarget }

/** A private file last read or written, as the precondition for rewriting it. */
export interface Held { id: string; sha256: string }

/** The signed-in owner's side: a public folder of immutable files plus private app state. */
export interface Owner {
  /** Sign in (a popup only when `interactive`), make `trove/published`, and share it anyone-with-link; `folderId` pins a folder that still exists. */
  connect(interactive: boolean, folderId?: string): Promise<Account>;
  /** From a click, once the token lapsed: sign in again as the same account. */
  reconnect(): Promise<void>;
  /** A fresh shared folder that writes go to from now on; the old one stays until trashed. */
  newPublished(): Promise<Account>;
  listPublished(): Promise<FileMeta[]>;
  /** By the owner's token, so it never counts against the per-IP download block. */
  readPublished(id: string): Promise<Bytes>;
  appendOps(device: string, bytes: Bytes): Promise<FileMeta>;
  writeSnapshot(bytes: Bytes): Promise<FileMeta>;
  trash(id: string): Promise<void>;
  listPrivate(): Promise<FileMeta[]>;
  readPrivate(id: string): Promise<Bytes>;
  /** No `prev`: create, refused as `changed` if `name` exists.  With `prev`: rewrite unless Drive holds other bytes. */
  writePrivate(name: string, bytes: Bytes, prev?: Held): Promise<FileMeta>;
  /** From a closing page: an ops file by fetch keepalive, started before returning; null when it can't start (no fresh token). */
  keepalive?(space: 'published' | 'private', name: string, bytes: Bytes): Promise<FileMeta> | null;
}

export interface Backend extends Reader {
  readonly owner: Owner | null;
  /** Load sign-in ahead of a click, so the popup opens inside the click's activation. */
  warm?(): void;
  /** Forget the token and the remembered account. */
  signOut?(): void;
}

export type BackendErrorCode =
  | 'sharing_refused' // the account may not share anyone-with-link (Workspace policy)
  | 'blocked'         // Google refuses anonymous downloads from this network; see retryAfterMs
  | 'throttled'       // our download budget is spent, or Drive's rate limit outlasted the backoff; see retryAfterMs
  | 'notfound'
  | 'auth'            // no usable token, a refused key, or a 403 Drive gives no other reason for
  | 'setup'           // the site's Google Cloud setup refuses this request (API key referrer restriction)
  | 'quota'           // the site's daily Drive API quota is spent
  | 'changed'         // a private file differs from the one last held
  | 'checksum'        // bytes differ from Drive's sha256Checksum
  | 'network'         // fetch threw: offline, or a response without CORS
  | 'toolarge'        // over a decode limit (LIMITS in core/records)
  | 'http';

export class BackendError extends Error {
  constructor(
    readonly code: BackendErrorCode,
    message: string = code,
    readonly extra: { status?: number; reason?: string; retryAfterMs?: number; current?: Held } = {},
  ) { super(message); }

  get retryAfterMs(): number | undefined { return this.extra.retryAfterMs; }
}

const KIND_RE = /^(ops|snapshot)-[A-Za-z0-9_.-]+\.jsonl\.gz$/;

export function fileKind(name: string): FileKind {
  const m = KIND_RE.exec(name);
  return m ? (m[1] as FileKind) : 'other';
}

/** `20261201T093000123Z`: sorts as text, safe in a file name. */
export const stamp = (ms: number): string => new Date(ms).toISOString().replace(/[-:.]/g, '');

/** The response body, refused as `toolarge` once it passes `max` bytes, before the rest downloads. */
export async function readCapped(res: Response, max: number, what: string): Promise<Bytes> {
  const tooLarge = () => new BackendError('toolarge', `${what}: over ${max} bytes`);
  if (Number(res.headers.get('content-length')) > max) throw tooLarge();
  return res.body ? drain(res.body, max, tooLarge) : new Uint8Array(await res.arrayBuffer());
}

export async function sha256Hex(bytes: Uint8Array<ArrayBuffer>): Promise<string> {
  const d = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  return Array.from(d, b => b.toString(16).padStart(2, '0')).join('');
}
