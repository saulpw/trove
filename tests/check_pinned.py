#!/usr/bin/env python3
"""Headless check of a pinned subdomain (saul.goodlinks.pw) against the built site.

saul.goodlinks.localhost stands in for it: Chromium resolves *.localhost to
the test server and treats it as a secure context (crypto.subtle needs one).  The subdomain shows only its
linkset, read-only, with no login; save shows only with the home site's login cookie,
and opens the home site's /_submit.

usage: check_pinned.py BUILD_DIR
"""

import os
import sys
import tempfile

from playwright.sync_api import sync_playwright

sys.path.insert(0, os.path.dirname(__file__))
from check_net_ui import serve  # noqa: E402

PINNED_URL = "https://raw.githubusercontent.com/saulpw/trove/links/trove.jsonl"


def main():
    root = sys.argv[1]
    srv, _ = serve(root)
    port = srv.server_address[1]
    problems = []
    try:
        with sync_playwright() as p, tempfile.TemporaryDirectory() as profile:
            browser = p.chromium.launch_persistent_context(profile, headless=True)
            page = browser.pages[0] if browser.pages else browser.new_page()
            page.on("console", lambda m: problems.append(f"{m.text} at {m.location.get('url')}") if m.type == "error" or "Content Security Policy" in m.text else None)
            page.on("pageerror", lambda e: problems.append(str(e)))
            # the linkset comes from GitHub; serve the built copy in its place
            browser.route(PINNED_URL, lambda r: r.fulfill(path=os.path.join(root, "trove.jsonl"), headers={"access-control-allow-origin": "*", "content-type": "text/plain; charset=utf-8"}))
            page.goto(f"http://saul.goodlinks.localhost:{port}/")
            page.wait_for_selector(".link", timeout=15000)
            cards = page.locator(".link").count()
            with open(os.path.join(root, "trove.jsonl")) as f:
                lines = sum(1 for line in f if line.strip())
            assert lines - 5 <= cards <= lines, (cards, lines)
            assert page.locator(".card-rating").count() == 0
            assert page.locator(".card-edit-btn, .add-tag-btn").count() == 0
            assert not page.locator("#connect-btn").is_visible()
            assert not page.locator("a[href='/_settings']").is_visible()
            home = page.locator("#home-link")
            assert home.text_content() == "goodlinks.localhost" and home.get_attribute("href") == f"http://goodlinks.localhost:{port}", home.get_attribute("href")
            assert page.title() == "saul.goodlinks", page.title()

            first = page.locator(".link").first
            assert page.locator("[data-act=save]").count() == 0
            home_page = browser.new_page()
            home_page.goto(f"http://goodlinks.localhost:{port}/_privacy")
            home_page.evaluate("document.cookie = 'trove_in=1; Domain=goodlinks.localhost; Path=/; Max-Age=60; SameSite=Lax'")
            home_page.close()
            page.reload()
            page.wait_for_selector(".link [data-act=save]", timeout=15000)
            url = first.get_attribute("data-url")
            with page.expect_popup() as pop:
                first.locator("[data-act=save]").click()
            submit = pop.value.url
            assert submit.startswith(f"http://goodlinks.localhost:{port}/_submit?url="), submit
            assert url in __import__("urllib.parse").parse.unquote(submit), submit
            tag = (first.get_attribute("data-tags") or "").split(" ")[0]
            if tag:
                page.goto(f"http://saul.goodlinks.localhost:{port}/{tag}")
                page.wait_for_selector(".link", timeout=15000)
                assert 0 < page.locator(".link").count() < cards
            browser.close()
    finally:
        srv.shutdown()
    assert not problems, problems
    print("PASS")


if __name__ == "__main__":
    main()
