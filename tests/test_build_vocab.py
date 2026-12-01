"""`make vocab` must not fail on a bad TAGS.md alias row: a typo can't block a deploy."""

import gzip
import json
import subprocess
from pathlib import Path

ROOT = Path(__file__).parent.parent

TAGS_MD = """# Tags

## Aliases

| Tag | Also shows under |
|-----|------------------|
| open-source | oss |
| bad/tag | x |
| empty |  |
| open-source | dev |
| lo-fi | lofi |
"""


def test_bad_alias_rows_warn_and_skip(tmp_path):
    src = tmp_path / "TAGS.md"
    out = tmp_path / "vocab" / "trove.jsonl.gz"
    src.write_text(TAGS_MD)
    run = subprocess.run(["make", "-s", "vocab", f"VOCAB_SRC={src}", f"VOCAB_OUT={out}"],
                         cwd=ROOT, capture_output=True, text=True)
    assert run.returncode == 0, run.stderr
    assert run.stderr.count("warning: skipped") == 3, run.stderr
    with gzip.open(out, "rt") as f:
        recs = [json.loads(line) for line in f if line.strip()]
    assert [(r["from"], r["to"]) for r in recs] == [("open-source", "oss"), ("lo-fi", "lofi")]
