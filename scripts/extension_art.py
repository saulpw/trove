#!/usr/bin/env python3
"""Render the extension icons from extension/icon.svg, and the Web Store
screenshot (1280x800: the panel over the help page) from a built site.

usage: extension_art.py BUILD_DIR SCREENSHOT_OUT
"""

import os
import sys

from playwright.sync_api import sync_playwright

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "tests"))
from check_net_ui import serve  # noqa: E402

ICON = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "extension", "icon.svg")
SIZES = [16, 32, 48, 128]


def main():
    build, shot = sys.argv[1:3]
    svg = open(ICON).read()
    with sync_playwright() as p:
        browser = p.chromium.launch(headless=True)
        for n in SIZES:
            page = browser.new_page(viewport={"width": n, "height": n})
            sized = svg.replace('width="128" height="128"', f'width="{n}" height="{n}"')
            page.set_content(f'<html><body style="margin:0;background:transparent">{sized}</body></html>')
            page.screenshot(path=os.path.join(os.path.dirname(ICON), f"icon-{n}.png"), omit_background=True)
            page.close()
        srv, base = serve(build)
        try:
            page = browser.new_page(viewport={"width": 1280, "height": 800})
            page.goto(base + "/?backend=fake")
            href = page.get_attribute("#bookmarklet", "href")
            page.goto(base + "/help")
            code = href[len("javascript:"):].replace("__TROVE_URL__=location.href", '__TROVE_URL__="https://goodlinks.pw/_help"')
            page.evaluate(code)
            page.keyboard.type("docs reference ")
            page.screenshot(path=shot)
        finally:
            srv.shutdown()
        browser.close()


if __name__ == "__main__":
    main()
