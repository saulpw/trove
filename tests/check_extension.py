#!/usr/bin/env python3
"""Headless check: Chromium loads the unpacked extension under its pinned ID,
and the options page shows the redirect URI to register on the OAuth client.
The background answers the panel's tag request, fed by the site sync message.

usage: check_extension.py EXTENSION_DIR
"""

import os
import sys
import tempfile

from playwright.sync_api import expect, sync_playwright

PINNED_ID = "cehmdigkeelmelbpneanpmnmiaogionf"


def main():
    ext = os.path.abspath(sys.argv[1])
    with sync_playwright() as p, tempfile.TemporaryDirectory() as profile:
        ctx = p.chromium.launch_persistent_context(
            profile, channel="chromium", headless=True,
            args=[f"--disable-extensions-except={ext}", f"--load-extension={ext}"])
        worker = ctx.service_workers[0] if ctx.service_workers else ctx.wait_for_event("serviceworker")
        ext_id = worker.url.split("/")[2]
        assert ext_id == PINNED_ID, ext_id
        page = ctx.new_page()
        errors = []
        page.on("pageerror", lambda e: errors.append(str(e)))
        page.goto(f"chrome-extension://{ext_id}/options.html")
        expect(page.locator("#redirect")).to_have_value(f"https://{PINNED_ID}.chromiumapp.org/")
        expect(page.locator("#who")).to_have_text("logged out")
        send = "m => chrome.runtime.sendMessage(m)"
        assert page.evaluate(send, {"type": "tags"}) == []
        page.evaluate(send, {"type": "site", "tags": ["games", "retro"], "user": "me@example.com"})
        assert sorted(page.evaluate(send, {"type": "tags"})) == ["games", "retro"]
        assert worker.evaluate("typeof self.document") == "undefined"
        ctx.close()
    assert not errors, errors
    print("PASS")


if __name__ == "__main__":
    main()
