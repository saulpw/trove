#!/usr/bin/env python3
"""Write the dtrove phase-0 probe fixture: small JSONL, gzip JSONL, and binary files plus manifest.json."""

import argparse
import gzip
import hashlib
import json
import random
from pathlib import Path

KINDS = ('jsonl', 'gz', 'bin')
WORDS = ('games retro tools music video writing science history design code data maps art '
         'food travel books film audio typography security network archive').split()


def link_record(rng: random.Random, i: int) -> str:
    slug = ''.join(rng.choices('abcdefghijklmnopqrstuvwxyz0123456789', k=12))
    return json.dumps({
        'op': f'{rng.getrandbits(64):016x}', 'type': 'link', 'ts': 1764547200 + i,
        'url': f'https://example.{rng.choice(["com", "org", "net"])}/{slug}',
        'title': ' '.join(rng.choices(WORDS, k=rng.randint(3, 9))).capitalize(),
        'tags': ' '.join(sorted(set(rng.choices(WORDS, k=rng.randint(1, 4))))),
        'notes': ''.join(rng.choices('abcdefghij klmnopqrstuvwxyz', k=rng.randint(0, 80))),
    })


def jsonl(rng: random.Random, target: int, fits) -> tuple[bytes, int]:
    lines: list[str] = []
    while True:
        lines.append(link_record(rng, len(lines)))
        body = ('\n'.join(lines) + '\n').encode()
        if not fits(body, target):
            lines.pop()
            return ('\n'.join(lines) + '\n').encode(), len(lines)


def make(kind: str, rng: random.Random, size: int) -> tuple[bytes, int | None]:
    if kind == 'bin':
        return rng.randbytes(size), None
    if kind == 'jsonl':
        return jsonl(rng, size, lambda b, t: len(b) <= t)
    # mtime=0: keeps gzip output byte-identical across runs for a seed
    raw, n = jsonl(rng, size, lambda b, t: len(gzip.compress(b, mtime=0)) <= t)
    return gzip.compress(raw, mtime=0), n


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument('outdir', type=Path)
    ap.add_argument('--count', type=int, default=300)
    ap.add_argument('--size', type=int, default=20480)
    ap.add_argument('--seed', type=int, default=1)
    args = ap.parse_args()

    rng = random.Random(args.seed)
    args.outdir.mkdir(parents=True, exist_ok=True)
    ext = {'jsonl': 'jsonl', 'gz': 'jsonl.gz', 'bin': 'bin'}
    entries = []
    for i in range(args.count):
        kind = KINDS[i % len(KINDS)]
        body, lines = make(kind, rng, args.size)
        name = f'f{i:03d}.{ext[kind]}'
        (args.outdir / name).write_bytes(body)
        entry = {'name': name, 'kind': kind, 'size': len(body), 'sha256': hashlib.sha256(body).hexdigest()}
        if lines is not None:
            entry['lines'] = lines
        entries.append(entry)
    manifest = {'seed': args.seed, 'count': args.count, 'files': entries}
    (args.outdir / 'manifest.json').write_text(json.dumps(manifest, indent=1) + '\n')
    total = sum(e['size'] for e in entries)
    print(f'{args.count} files, {total} bytes, manifest.json in {args.outdir}')


if __name__ == '__main__':
    main()
