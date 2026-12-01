type Mode = 'list' | 'key' | 'usercontent' | 'paced' | 'watch';
type Outcome = 'ok' | 'mismatch' | 'interstitial' | 'blocked' | 'http' | 'cors';

interface DriveFile { id: string; name: string; size?: string; mimeType?: string; sha256Checksum?: string }
interface ManifestEntry { name: string; kind: string; size: number; sha256: string; lines?: number }
interface Attempt {
  n: number; run: number; mode: Mode; time: string; ms: number; file: string; id: string; host: string;
  status: number; contentType: string; bytes: number; sha256: string; expectedSha256: string;
  outcome: Outcome; note: string;
}
interface Run {
  run: number; mode: Mode; started: string; requests: number; ok: number;
  firstFailure: number | null; firstFailureSeconds: number | null; outcomes: Record<string, number>;
}

const API = 'https://www.googleapis.com/drive/v3/files';
const keyUrl = (id: string, key: string) => `${API}/${encodeURIComponent(id)}?alt=media&key=${encodeURIComponent(key)}`;
const usercontentUrl = (id: string) =>
  `https://drive.usercontent.google.com/download?id=${encodeURIComponent(id)}&export=download`;

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const input = (id: string) => $<HTMLInputElement>(id);
const num = (id: string) => Number(input(id).value);

let files: DriveFile[] = [];
let manifest = new Map<string, ManifestEntry>();
const requests: Attempt[] = [];
const runs: Run[] = [];
let abort = new AbortController();
let busy = false;

function remember(id: string) {
  const el = input(id);
  try { el.value = localStorage.getItem('probe.' + id) ?? ''; } catch { /* storage unavailable */ }
  el.addEventListener('change', () => { try { localStorage.setItem('probe.' + id, el.value); } catch { /* storage unavailable */ } });
}

function setStatus(text: string) { $('status').textContent = text; }

async function sha256Hex(buf: ArrayBuffer): Promise<string> {
  const d = new Uint8Array(await crypto.subtle.digest('SHA-256', buf));
  return Array.from(d, b => b.toString(16).padStart(2, '0')).join('');
}

async function gunzipLines(buf: ArrayBuffer): Promise<number> {
  const stream = new Blob([buf]).stream().pipeThrough(new DecompressionStream('gzip'));
  const text = await new Response(stream).text();
  return text.split('\n').filter(Boolean).length;
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise(resolve => {
    const t = setTimeout(resolve, ms);
    signal.addEventListener('abort', () => { clearTimeout(t); resolve(); }, { once: true });
  });
}

function snippet(text: string): string {
  try {
    const err = JSON.parse(text).error;
    if (err) return `${err.errors?.[0]?.reason ?? ''} ${err.message ?? ''}`.trim();
  } catch { /* not JSON */ }
  const title = /<title>([^<]*)<\/title>/i.exec(text)?.[1];
  return (title ? `[${title}] ` : '') + text.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 160);
}

function isBlockPage(text: string): boolean {
  return /automated queries|unusual traffic|sorry/i.test(text);
}

function looksHtml(contentType: string, buf: ArrayBuffer): boolean {
  if (/html/i.test(contentType)) return true;
  const head = new TextDecoder().decode(buf.slice(0, 64)).trimStart().toLowerCase();
  return head.startsWith('<!doctype html') || head.startsWith('<html');
}

async function probe(run: Run, mode: Mode, url: string, file: DriveFile | null, signal: AbortSignal):
    Promise<{ req: Attempt; body: ArrayBuffer | null }> {
  const started = performance.now();
  const expected = file ? manifest.get(file.name)?.sha256 ?? file.sha256Checksum ?? '' : '';
  const req: Attempt = {
    n: requests.length + 1, run: run.run, mode, time: new Date().toISOString(), ms: 0,
    file: file?.name ?? '(listing)', id: file?.id ?? '', host: new URL(url).host,
    status: 0, contentType: '', bytes: 0, sha256: '', expectedSha256: expected, outcome: 'cors', note: '',
  };
  let res: Response;
  let body: ArrayBuffer;
  try {
    res = await fetch(url, { cache: 'no-store', credentials: 'omit', signal });
    body = await res.arrayBuffer();
  } catch (e) {
    req.note = signal.aborted ? 'aborted' : `fetch threw (CORS or network): ${(e as Error).message}`;
    req.ms = Math.round(performance.now() - started);
    record(run, req);
    return { req, body: null };
  }
  req.ms = Math.round(performance.now() - started);
  req.status = res.status;
  req.contentType = res.headers.get('content-type') ?? '';
  req.bytes = body.byteLength;
  req.sha256 = await sha256Hex(body);
  const text = () => new TextDecoder().decode(body.slice(0, 4096));
  if (!res.ok) {
    req.note = snippet(text());
    req.outcome = (res.status === 403 || res.status === 429) && (isBlockPage(text()) || /html/i.test(req.contentType))
      ? 'blocked' : 'http';
  } else if (file && looksHtml(req.contentType, body) && !/\.html?$/i.test(file.name)) {
    req.outcome = 'interstitial';
    req.note = snippet(text());
  } else if (file && expected && expected !== req.sha256) {
    req.outcome = 'mismatch';
  } else {
    req.outcome = 'ok';
    if (file && !expected) req.note = 'unverified: no manifest or Drive sha256';
    const entry = file && manifest.get(file.name);
    if (entry?.kind === 'gz' && entry.lines !== undefined) {
      const lines = await gunzipLines(body).catch(() => -1);
      if (lines !== entry.lines) { req.outcome = 'mismatch'; req.note = `gunzip lines ${lines} != ${entry.lines}`; }
    }
  }
  record(run, req);
  return { req, body };
}

function newRun(mode: Mode): Run {
  const run: Run = {
    run: runs.length + 1, mode, started: new Date().toISOString(), requests: 0, ok: 0,
    firstFailure: null, firstFailureSeconds: null, outcomes: {},
  };
  runs.push(run);
  return run;
}

function record(run: Run, req: Attempt) {
  requests.push(req);
  run.requests++;
  run.outcomes[req.outcome] = (run.outcomes[req.outcome] ?? 0) + 1;
  if (req.outcome === 'ok') run.ok++;
  else if (run.firstFailure === null && req.note !== 'aborted') {
    run.firstFailure = run.requests;
    run.firstFailureSeconds = Math.round((Date.parse(req.time) - Date.parse(run.started)) / 1000);
  }
  const tr = document.createElement('tr');
  tr.className = req.outcome;
  const cells = [req.n, req.run, req.mode, req.time.slice(11, 19), req.ms, req.file, req.status || '-',
    req.contentType.split(';')[0], req.bytes, req.sha256.slice(0, 12), req.outcome, req.note];
  for (const c of cells) {
    const td = document.createElement('td');
    td.textContent = String(c);
    tr.appendChild(td);
  }
  $('log').querySelector('tbody')!.prepend(tr);
  renderSummary();
}

function renderSummary() {
  const tbody = $('summary').querySelector('tbody')!;
  tbody.replaceChildren(...runs.map(r => {
    const tr = document.createElement('tr');
    const outcomes = Object.entries(r.outcomes).map(([k, v]) => `${k}:${v}`).join(' ');
    for (const c of [r.run, r.mode, r.started.slice(11, 19), r.requests, r.ok, r.firstFailure ?? '-',
      r.firstFailureSeconds ?? '-', outcomes]) {
      const td = document.createElement('td');
      td.textContent = String(c);
      tr.appendChild(td);
    }
    return tr;
  }));
}

function creds(): { folder: string; key: string } | null {
  const folder = input('folder').value.trim();
  const key = input('key').value.trim();
  if (!folder || !key) { setStatus('Folder ID and API key are required.'); return null; }
  return { folder, key };
}

async function listFolder(signal: AbortSignal): Promise<boolean> {
  const c = creds();
  if (!c) return false;
  const run = newRun('list');
  const found: DriveFile[] = [];
  let pageToken = '';
  do {
    const params = new URLSearchParams({
      q: `'${c.folder.replace(/'/g, "\\'")}' in parents and trashed=false`,
      fields: 'nextPageToken,files(id,name,size,mimeType,sha256Checksum)',
      pageSize: String(num('pagesize') || 100), orderBy: 'name', key: c.key,
    });
    if (pageToken) params.set('pageToken', pageToken);
    const { req, body } = await probe(run, 'list', `${API}?${params}`, null, signal);
    if (req.status !== 200 || !body) { setStatus(`Listing failed: ${req.outcome} ${req.note}`); return false; }
    const page = JSON.parse(new TextDecoder().decode(body));
    found.push(...page.files);
    req.note = `page of ${page.files.length}`;
    pageToken = page.nextPageToken ?? '';
  } while (pageToken && !signal.aborted);
  files = found.filter(f => f.name !== 'manifest.json' && f.mimeType !== 'application/vnd.google-apps.folder');
  if (!files.length) { setStatus(`Listed ${found.length} entries; no files to probe.`); return false; }
  const unmatched = manifest.size ? files.filter(f => !manifest.has(f.name)).length : 0;
  const withSha = files.filter(f => f.sha256Checksum).length;
  setStatus(`Listed ${found.length} entries in ${run.requests} page(s); ${files.length} files to probe, ` +
    `${withSha} with Drive sha256Checksum` +
    (manifest.size ? `, ${unmatched} not in manifest.` : '; no manifest loaded, using Drive sha256Checksum.'));
  return true;
}

async function ensureListed(signal: AbortSignal) {
  return files.length > 0 || await listFolder(signal);
}

async function downloadAll(mode: 'key' | 'usercontent' | 'paced', signal: AbortSignal) {
  if (!await ensureListed(signal)) return;
  const key = creds()!.key;
  const run = newRun(mode);
  const delay = 1000 * (mode === 'paced' ? num('paceinterval') : num('burstdelay'));
  const stopAfter = num('stopafter') || 3;
  const todo = files.slice(0, num(mode === 'paced' ? 'pacedmax' : 'max') || files.length);
  let failures = 0;
  for (const [i, f] of todo.entries()) {
    if (signal.aborted) break;
    const t0 = performance.now();
    setStatus(`Run ${run.run} ${mode}: ${i + 1}/${todo.length} ${f.name}`);
    const { req } = await probe(run, mode, mode === 'usercontent' ? usercontentUrl(f.id) : keyUrl(f.id, key), f, signal);
    failures = req.outcome === 'ok' || req.outcome === 'mismatch' ? 0 : failures + 1;
    if (failures >= stopAfter) { setStatus(`Run ${run.run} ${mode}: stopped after ${failures} consecutive failures.`); return; }
    const wait = delay - (performance.now() - t0);
    if (wait > 0 && i + 1 < todo.length) await sleep(wait, signal);
  }
  setStatus(`Run ${run.run} ${mode}: ${signal.aborted ? 'stopped' : 'done'}, ${run.ok}/${run.requests} ok.`);
}

async function watchRecovery(signal: AbortSignal) {
  if (!await ensureListed(signal)) return;
  const key = creds()!.key;
  const run = newRun('watch');
  const f = files[0];
  while (!signal.aborted) {
    const { req } = await probe(run, 'watch', keyUrl(f.id, key), f, signal);
    if (req.outcome === 'ok') { setStatus(`Run ${run.run} watch: key reads work again at ${req.time}.`); return; }
    setStatus(`Run ${run.run} watch: still ${req.outcome} at ${req.time.slice(11, 19)}; next try in ${num('watchinterval')} min.`);
    await sleep(60_000 * num('watchinterval'), signal);
  }
}

async function runAll(signal: AbortSignal) {
  const steps: [string, (s: AbortSignal) => Promise<unknown>][] = [
    ['list', listFolder],
    ['usercontent', s => downloadAll('usercontent', s)],
    ['key burst', s => downloadAll('key', s)],
    ['usercontent during key block', s => downloadAll('usercontent', s)],
    ['key recovery watch', watchRecovery],
    ['key paced', s => downloadAll('paced', s)],
  ];
  files = [];
  for (const [name, step] of steps) {
    if (signal.aborted) break;
    if (await step(signal) === false) throw new Error(`step ${name} failed: ${$('status').textContent}`);
  }
  setStatus(signal.aborted ? 'Run all: stopped.' : `Run all: done, ${requests.length} requests.`);
}

function results() {
  return {
    probe: 'dtrove-probe v1', savedAt: new Date().toISOString(), origin: location.origin,
    userAgent: navigator.userAgent, folder: input('folder').value.trim(),
    settings: Object.fromEntries(['pagesize', 'burstdelay', 'paceinterval', 'max', 'pacedmax', 'stopafter', 'watchinterval']
      .map(id => [id, num(id)])),
    manifestFiles: manifest.size, listedFiles: files.length,
    driveSha256: files.filter(f => f.sha256Checksum).length, runs, requests,
  };
}

function save() {
  const blob = new Blob([JSON.stringify(results(), null, 1)], { type: 'application/json' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `dtrove-probe-${new Date().toISOString().replace(/[:.]/g, '-')}.json`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 10_000);
}

function exclusive(task: (signal: AbortSignal) => Promise<unknown>) {
  return async () => {
    if (busy) { setStatus('A run is in progress; press Stop first.'); return; }
    busy = true;
    abort = new AbortController();
    document.documentElement.dataset.probe = 'running';
    try {
      await task(abort.signal);
      document.documentElement.dataset.probe = 'done';
    } catch (e) {
      setStatus(`Error: ${(e as Error).message}`);
      document.documentElement.dataset.probe = 'error';
    } finally { busy = false; }
  };
}

async function loadManifest() {
  const file = input('manifest').files?.[0];
  if (!file) return;
  try {
    const data = JSON.parse(await file.text()) as { files: ManifestEntry[] };
    manifest = new Map(data.files.map(e => [e.name, e]));
    setStatus(`Manifest: ${manifest.size} files.`);
  } catch (e) {
    setStatus(`Manifest unreadable: ${(e as Error).message}`);
  }
}

if (!crypto.subtle) setStatus('Needs a secure context (https or localhost) for SHA-256.');
Object.assign(window, { probeResults: results });
remember('folder');
remember('key');
input('manifest').addEventListener('change', loadManifest);
input('folder').addEventListener('change', () => { files = []; });
$('list').addEventListener('click', exclusive(listFolder));
$('run-key').addEventListener('click', exclusive(s => downloadAll('key', s)));
$('run-uc').addEventListener('click', exclusive(s => downloadAll('usercontent', s)));
$('run-paced').addEventListener('click', exclusive(s => downloadAll('paced', s)));
$('run-watch').addEventListener('click', exclusive(watchRecovery));
$('run-all').addEventListener('click', exclusive(runAll));
$('stop').addEventListener('click', () => abort.abort());
$('save').addEventListener('click', save);
$('clear').addEventListener('click', () => {
  requests.length = 0;
  runs.length = 0;
  $('log').querySelector('tbody')!.replaceChildren();
  renderSummary();
});
