#!/usr/bin/env python3
"""Write the browser-specific manifest.json from extension/manifest.json.

usage: extension_manifest.py chrome|chrome-store|firefox SRC OUT

chrome-store has no `key`: the Web Store assigns the ID.
"""

import json
import sys


def main():
    browser, src, out = sys.argv[1:4]
    m = json.load(open(src))
    if browser.startswith("chrome"):
        m.pop("browser_specific_settings")
        if browser == "chrome-store":
            m.pop("key")
    else:
        m.pop("key")
        m["background"] = {"scripts": [m["background"]["service_worker"]]}
    with open(out, "w") as f:
        json.dump(m, f, indent=2)
        f.write("\n")


if __name__ == "__main__":
    main()
