import { fromBase64url, toBase64url } from './b64';
import { formatOps, LIMITS, LimitError, parseOps, type Parsed, type Rec } from './records';

export type CodecErrorCode = 'format' | 'toolarge' | 'needkey' | 'unexpected-plain' | 'decrypt' | 'badkey';

export class CodecError extends Error {
  constructor(readonly code: CodecErrorCode, message: string = code) { super(message); }
}

type Bytes = Uint8Array<ArrayBuffer>;

const MAGIC = [0x54, 0x52, 0x45, 0x31]; // "TRE1"
const IV_BYTES = 12;
const isGzip = (b: Uint8Array) => b.length > 2 && b[0] === 0x1f && b[1] === 0x8b;
const isSealed = (b: Uint8Array) => b.length > MAGIC.length + IV_BYTES && MAGIC.every((m, i) => b[i] === m);

/** Every chunk of `stream` as one array; past `max` bytes it cancels the rest and throws `tooLarge()`. */
export async function drain(stream: ReadableStream<Uint8Array>, max: number, tooLarge: () => Error): Promise<Bytes> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.length;
    if (total > max) {
      await reader.cancel().catch(() => {});
      throw tooLarge();
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let at = 0;
  for (const c of chunks) { out.set(c, at); at += c.length; }
  return out;
}

const pipe = (bytes: Bytes, t: CompressionStream | DecompressionStream, max: number): Promise<Bytes> =>
  drain(new Blob([bytes]).stream().pipeThrough(t), max, () => new CodecError('toolarge', `over ${max} bytes`));

export const gzip = (bytes: Bytes): Promise<Bytes> => pipe(bytes, new CompressionStream('gzip'), Infinity);

/** Throws `toolarge` past `max` decompressed bytes, `format` on bad gzip. */
export async function gunzip(bytes: Bytes, max: number): Promise<Bytes> {
  try {
    return await pipe(bytes, new DecompressionStream('gzip'), max);
  } catch (e) {
    throw e instanceof CodecError ? e : new CodecError('format', 'bad gzip data');
  }
}

export const generateKey = (): Promise<CryptoKey> =>
  crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, true, ['encrypt', 'decrypt']);

export async function exportKey(key: CryptoKey): Promise<string> {
  return toBase64url(new Uint8Array(await crypto.subtle.exportKey('raw', key)));
}

/** A 256-bit AES-GCM key from its 43-char base64url form. */
export async function importKey(s: string): Promise<CryptoKey> {
  const raw = fromBase64url(s);
  if (!raw || raw.length !== 32) throw new CodecError('badkey', 'key must be 32 bytes of base64url');
  return crypto.subtle.importKey('raw', raw, 'AES-GCM', true, ['encrypt', 'decrypt']);
}

/** JSONL -> gzip -> AES-GCM when a key is given ("TRE1" + 12-byte IV + ciphertext). */
export async function encodeOps(records: readonly Rec[], key?: CryptoKey): Promise<Bytes> {
  const gz = await gzip(new TextEncoder().encode(formatOps(records)));
  if (!key) return gz;
  const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, gz));
  const out = new Uint8Array(MAGIC.length + IV_BYTES + ct.length);
  out.set(MAGIC, 0);
  out.set(iv, MAGIC.length);
  out.set(ct, MAGIC.length + IV_BYTES);
  return out;
}

/** With a key only sealed files decode, without one only plain gzip; bad records count in `rejected`. */
export async function decodeOps(bytes: Bytes, key?: CryptoKey, now = Date.now()): Promise<Parsed> {
  if (bytes.length > LIMITS.compressedBytes) throw new CodecError('toolarge', 'compressed file too large');
  let gz: Bytes;
  if (isSealed(bytes)) {
    if (!key) throw new CodecError('needkey', 'file is encrypted');
    const iv = bytes.slice(MAGIC.length, MAGIC.length + IV_BYTES);
    try {
      gz = new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, key, bytes.slice(MAGIC.length + IV_BYTES)));
    } catch {
      throw new CodecError('decrypt', 'wrong key or damaged file');
    }
  } else if (isGzip(bytes)) {
    if (key) throw new CodecError('unexpected-plain', 'expected an encrypted file');
    gz = bytes;
  } else {
    throw new CodecError('format', 'not a trove ops file');
  }

  const raw = await gunzip(gz, LIMITS.fileBytes);
  try {
    return await parseOps(new TextDecoder().decode(raw), now);
  } catch (e) {
    throw e instanceof LimitError ? new CodecError('toolarge', e.message) : e;
  }
}
