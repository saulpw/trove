#!/usr/bin/env python3
"""Write DIR/index.jsonl listing DIR's published trove files, so a static host serves the folder as a followable URL."""

import argparse
import hashlib
import json
import re
from datetime import datetime, timezone
from pathlib import Path

NAME_RE = re.compile(r'^(ops|snapshot)-[A-Za-z0-9_.-]+\.jsonl\.gz$')
HEADER = {'trove': 'index', 'v': 1}


def entry(path: Path) -> dict:
    st = path.stat()
    modified = datetime.fromtimestamp(st.st_mtime, timezone.utc).isoformat(timespec='seconds').replace('+00:00', 'Z')
    return {'name': path.name, 'size': st.st_size, 'sha256': hashlib.sha256(path.read_bytes()).hexdigest(), 'modified': modified}


def write_index(folder: Path) -> list[dict]:
    entries = [entry(p) for p in sorted(folder.iterdir()) if p.is_file() and NAME_RE.match(p.name)]
    lines = [json.dumps(HEADER)] + [json.dumps(e) for e in entries]
    (folder / 'index.jsonl').write_text('\n'.join(lines) + '\n')
    return entries


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument('dir', type=Path, help='folder of ops-*.jsonl.gz / snapshot-*.jsonl.gz')
    folder = ap.parse_args().dir
    print(f"{folder / 'index.jsonl'}: {len(write_index(folder))} files")


if __name__ == '__main__':
    main()
