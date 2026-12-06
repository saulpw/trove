"""`scripts/trove_index.py` lists only published files, by name, with the size and sha256 the site checks."""

import hashlib
import json
import os

from trove_index import write_index


def test_index_lists_published_files_sorted_with_hashes(tmp_path):
    files = {'snapshot-20261204T120000000Z.jsonl.gz': b'snap', 'ops-laptop-20261204T130000000Z.jsonl.gz': b'ops!',
             'ops-a.jsonl': b'no', 'notes.txt': b'no', 'index.jsonl': b'stale'}
    for name, body in files.items():
        (tmp_path / name).write_bytes(body)
    (tmp_path / 'ops-dir.jsonl.gz').mkdir()
    os.utime(tmp_path / 'snapshot-20261204T120000000Z.jsonl.gz', (0, 1796385600))

    entries = write_index(tmp_path)

    lines = [json.loads(l) for l in (tmp_path / 'index.jsonl').read_text().splitlines()]
    assert lines[0] == {'trove': 'index', 'v': 1}
    assert lines[1:] == entries
    assert [e['name'] for e in entries] == ['ops-laptop-20261204T130000000Z.jsonl.gz', 'snapshot-20261204T120000000Z.jsonl.gz']
    assert entries[1] == {'name': 'snapshot-20261204T120000000Z.jsonl.gz', 'size': 4,
                          'sha256': hashlib.sha256(b'snap').hexdigest(), 'modified': '2026-12-04T12:00:00Z'}
