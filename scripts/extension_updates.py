#!/usr/bin/env python3
"""Write updates.json (Firefox's self-hosted update manifest) and trove.xpi (the
newest version, the install link's target) in the release directory.

usage: extension_updates.py RELEASE_DIR
"""

import json
import os
import re
import shutil
import sys

GUID = "trove@goodlinks.pw"
BASE = "https://goodlinks.pw/ext/"


def main():
    d = sys.argv[1]
    versions = sorted((tuple(int(n) for n in m.group(1).split(".")), m.group(0))
                      for f in os.listdir(d) if (m := re.fullmatch(r"trove-([\d.]+)\.xpi", f)))
    updates = [{"version": ".".join(map(str, v)), "update_link": BASE + f} for v, f in versions]
    with open(os.path.join(d, "updates.json"), "w") as out:
        json.dump({"addons": {GUID: {"updates": updates}}}, out, indent=2)
        out.write("\n")
    if versions:
        shutil.copyfile(os.path.join(d, versions[-1][1]), os.path.join(d, "trove.xpi"))


if __name__ == "__main__":
    main()
