#!/usr/bin/env python3
"""Run the dtrove Drive probe unattended: serve _build, drive headless Chromium, save results JSON."""

import argparse
import functools
import http.server
import json
import sys
import threading
import time
from datetime import datetime
from pathlib import Path

from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parent.parent
TROVE = Path.home() / 'git/trove'
KEY_FILE = TROVE / '.meta/secrets/dtrove-drive-key'
MANIFEST = TROVE / '.meta/tmp/dtrove-probe-fixture/manifest.json'
SPIKES = TROVE / '.meta/spikes'


class QuietHandler(http.server.SimpleHTTPRequestHandler):
    def log_message(self, format: str, *args: object) -> None:
        del format, args


def serve(directory: Path, port: int) -> http.server.ThreadingHTTPServer:
    handler = functools.partial(QuietHandler, directory=str(directory))
    server = http.server.ThreadingHTTPServer(('127.0.0.1', port), handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    return server


def summarize(results: dict) -> str:
    lines = [f"listed {results['listedFiles']} files, {results['driveSha256']} with Drive sha256Checksum"]
    lines.append(f"{'run':>3} {'mode':<12} {'reqs':>4} {'ok':>4} {'1st fail':>8} {'at s':>5}  outcomes")
    for r in results['runs']:
        outcomes = ' '.join(f'{k}:{v}' for k, v in r['outcomes'].items())
        lines.append(f"{r['run']:>3} {r['mode']:<12} {r['requests']:>4} {r['ok']:>4} "
                     f"{r['firstFailure'] or '-':>8} {r['firstFailureSeconds'] if r['firstFailureSeconds'] is not None else '-':>5}  {outcomes}")
    watch = [q for q in results['requests'] if q['mode'] == 'watch']
    blocked = next((q for q in results['requests'] if q['mode'] == 'key' and q['outcome'] != 'ok'), None)
    if watch and blocked and watch[-1]['outcome'] == 'ok':
        mins = (datetime.fromisoformat(watch[-1]['time'].replace('Z', '+00:00'))
                - datetime.fromisoformat(blocked['time'].replace('Z', '+00:00'))).total_seconds() / 60
        lines.append(f'key block cleared within {mins:.1f} min of the first key failure')
    notes = sorted({f"{q['mode']}/{q['outcome']}: {q['note'][:90]}" for q in results['requests']
                    if q['outcome'] != 'ok' and q['note']})
    lines += notes[:12]
    return '\n'.join(lines)


def run(folder: str, key: str, out: Path, *, settings: dict | None = None, port: int = 8888,
        manifest: Path = MANIFEST, setup_page=None, timeout_s: float = 4 * 3600) -> dict:
    server = serve(ROOT / '_build', port)
    try:
        with sync_playwright() as pw:
            browser = pw.chromium.launch(headless=True)
            page = browser.new_page()
            if setup_page:
                setup_page(page)
            # localhost, not 127.0.0.1: the API key's referrer list names http://localhost:8888/*
            page.goto(f'http://localhost:{port}/net/probe.html')
            page.fill('#folder', folder)
            page.fill('#key', key)
            page.set_input_files('#manifest', str(manifest))
            for field, value in (settings or {}).items():
                page.fill(f'#{field}', str(value))
            page.click('#run-all')
            deadline = time.monotonic() + timeout_s
            last = ''
            while (state := page.evaluate('document.documentElement.dataset.probe')) == 'running':
                status = page.text_content('#status') or ''
                if status != last:
                    print(f"{datetime.now():%H:%M:%S} {status}", flush=True)
                    last = status
                if time.monotonic() > deadline:
                    page.click('#stop')
                    break
                page.wait_for_timeout(2000)
            print(f"{datetime.now():%H:%M:%S} {page.text_content('#status')}", flush=True)
            results = page.evaluate('window.probeResults()')
            results['runnerState'] = state
            browser.close()
    finally:
        server.shutdown()
    out.write_text(json.dumps(results, indent=1) + '\n')
    return results


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument('folder')
    ap.add_argument('--port', type=int, default=8888)
    args = ap.parse_args()
    if not KEY_FILE.is_file():
        sys.exit(f'missing API key file {KEY_FILE}')
    if not MANIFEST.is_file():
        sys.exit(f'missing fixture manifest {MANIFEST}; run make probe-fixture PROBE_FIXTURE={MANIFEST.parent}')
    key = KEY_FILE.read_text().strip()
    out = SPIKES / f'dtrove-probe-results-{datetime.now():%Y-%m-%d-%H%M}.json'
    results = run(args.folder, key, out, port=args.port)
    print(f'\nresults: {out}\n{summarize(results)}')


if __name__ == '__main__':
    main()
