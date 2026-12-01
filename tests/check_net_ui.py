#!/usr/bin/env python3
"""Headless check of the networked app (/net/) on the fake backend.

Serves _build with Netlify's /net/* fallback, then drives Chromium through:
signed-out follow, cold-start progress, connect, vote (root and tag page),
save, the share panel and encryption rotation, the Google block notice, the
bookmarklet popup add, unfollow, and the community archive (back up now, a
vanished source kept in the archive view).  Fails on any CSP violation or page
error.  With an output directory, saves desktop and phone screenshots there.

usage: check_net_ui.py BUILD_DIR [SCREENSHOT_DIR]
"""

import functools
import http.server
import os
import sys
import threading

from playwright.sync_api import expect, sync_playwright

DESKTOP = {"width": 1280, "height": 900}
PHONE = {"width": 390, "height": 844}


def serve(root):
    class Handler(http.server.SimpleHTTPRequestHandler):
        def log_message(self, format: str, *args: object) -> None:
            del format, args

        def send_head(self):
            path = self.path.split("?")[0]
            if path.startswith("/net/") and not os.path.isfile(os.path.join(root, path.lstrip("/"))):
                self.path = "/net/add.html" if path == "/net/add" else "/net/index.html"
            return super().send_head()

    srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), functools.partial(Handler, directory=root))
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    return srv, f"http://127.0.0.1:{srv.server_address[1]}"


class Run:
    def __init__(self, browser, base, shots):
        self.base, self.shots, self.problems = base, shots, []
        self.ctx = browser.new_context(viewport=DESKTOP)
        self.ctx.grant_permissions(["clipboard-read", "clipboard-write"], origin=base)
        self.ctx.on("page", self.watch)
        self.page = self.ctx.new_page()

    def watch(self, page):
        page.on("console", lambda m: self.problems.append(m.text) if "Content Security Policy" in m.text or m.type == "error" else None)
        page.on("pageerror", lambda e: self.problems.append(f"pageerror: {e}"))

    def shot(self, name, page=None):
        if self.shots:
            (page or self.page).screenshot(path=os.path.join(self.shots, f"{name}.png"), full_page=True)

    def own(self, expr):
        return self.page.evaluate(f"() => {{ const o = window.troveNet.own(); return {expr}; }}")

    def card(self, url):
        return self.page.locator(f'.link[data-url="{url}"]')


def check(run):
    pg = run.page
    pg.goto(run.base + "/net/?backend=fake")
    expect(pg.locator("#readonly-note")).to_be_visible()
    expect(pg.locator("#connect-btn")).to_be_visible()
    run.shot("01-empty-signed-out")

    print("follow while signed out")
    pg.click('a[data-nav="/_follows"]')
    expect(pg.locator("#follows-view .warn")).to_contain_text("Google email")
    for name in ["fake-alice-folder", "fake-bob-folder", "fake-carol-folder", "fake-dave-folder"]:
        pg.click(f'#demo-follows a:text-is("{name}")')
        pg.click('#follow-form button[type="submit"]')
    expect(pg.locator(".source")).to_have_count(4)
    expect(pg.locator("#progress")).to_be_visible()
    run.shot("02-follows-cold-start")
    expect(pg.locator("#progress")).to_be_hidden(timeout=20000)
    expect(pg.locator('.source[data-source="drive:fake-carol-folder"]')).to_contain_text("1/1 files")
    run.shot("03-follows-synced")

    print("connect Drive; local follows move into the own trove")
    pg.click("#connect-btn")
    expect(pg.locator("#account")).to_have_text("me@example.com")
    expect(pg.locator("#follows-where")).to_contain_text("Google Drive")
    assert run.own("o.follows().length") == 4, "follows moved into Drive"

    print("root page: via and score, vote, save")
    pg.click('h1 a[data-nav=""]')
    nethack = "https://www.nethack.org/"
    expect(run.card(nethack)).to_contain_text("via fake-alice-folder, fake-bob-folder")
    expect(run.card(nethack).locator(".rating-value")).to_have_text("2")
    pico = "https://www.lexaloffle.com/pico-8.php"
    expect(run.card(pico)).to_contain_text("via fake-bob-folder")
    run.card(nethack).locator('[data-act="up"]').click()
    expect(run.card(nethack).locator(".rating-value")).to_have_text("3")
    expect(run.card(nethack).locator(".vote-up")).to_have_class("net-act vote-up on")
    assert run.own("o.records().some(r => r.type === 'vote' && r.url === %r && r.tag === '' && r.v === 1)" % nethack)
    run.card(pico).locator('[data-act="save"]').click()
    expect(run.card(pico)).to_contain_text("yours")
    assert run.own("o.records().some(r => r.type === 'save' && r.url === %r && r.via === 'drive:fake-bob-folder')" % pico)
    run.shot("04-root-signed-in")

    print("tag page: votes go to every active tag, per-tag scores shown")
    pg.evaluate("() => window.troveNet.own().flush()")
    pg.goto(run.base + "/net/games/roguelike?backend=fake")
    brogue = "https://brogue.dev/"
    expect(run.card(brogue).locator(".tag-scores")).to_have_text("games 1 · roguelike 1")
    run.card(brogue).locator('[data-act="down"]').click()
    expect(run.card(brogue)).to_be_hidden()
    expect(pg.locator("#link-count")).to_contain_text("1 hidden")
    votes = run.own("o.records().filter(r => r.type === 'vote' && r.url === %r).map(r => r.tag + r.v).sort()" % brogue)
    assert votes == ["games-1", "roguelike-1"], votes
    run.shot("05-tag-page")

    print("share panel and encryption rotation")
    pg.click("#share-btn")
    expect(pg.locator("#share-panel .warn")).to_contain_text("separate Google account")
    link = pg.input_value("#share-link")
    assert "#follow=fake-published-folder" in link, link
    pg.click("#share-copy")
    expect(pg.locator("#share-status")).to_have_text("Copied.")
    pg.check("#share-encrypt")
    expect(pg.locator("#share-rotate")).to_be_visible()
    run.shot("06-share-panel")
    pg.click("#share-rotate-go")
    expect(pg.locator("#share-status")).to_contain_text("Send the new link", timeout=10000)
    rotated = pg.input_value("#share-link")
    assert rotated != link and "." in rotated.split("#follow=")[1], rotated
    pg.click("#share-close")

    print("Google block notice")
    pg.evaluate("""async () => {
      const b = window.troveNet.backend;
      b.blockFor(20 * 60_000);
      await b.addFile('fake-alice-folder', 'ops-later-1.jsonl.gz', new Uint8Array([1, 2, 3]));
      await window.troveNet.engine.checkNow('drive:fake-alice-folder');
    }""")
    expect(pg.locator("#notice")).to_contain_text("rate-limiting your network", timeout=10000)
    expect(pg.locator("#notice")).to_contain_text("20 min")
    run.shot("07-block-notice")

    print("bookmarklet popup adds a link and closes")
    href = pg.get_attribute("#net-bookmarklet", "href")
    assert href.startswith("javascript:"), href
    other = run.ctx.new_page()
    other.goto(run.base + "/help.html")
    with other.expect_popup() as info:
        other.evaluate(href[len("javascript:"):])
    popup = info.value
    popup.set_viewport_size({"width": 460, "height": 600})
    expect(popup.locator("#add-url")).to_have_value(run.base + "/help.html")
    expect(popup.locator("#add-submit")).to_be_enabled(timeout=10000)
    popup.fill("#add-tags", "help docs")
    run.shot("08-add-popup", popup)
    with popup.expect_event("close", timeout=10000):
        popup.click("#add-submit")
    other.close()
    pg.click('h1 a[data-nav=""]')
    expect(run.card(run.base + "/help.html")).to_contain_text("yours", timeout=10000)

    print("unfollow and check now")
    pg.click('a[data-nav="/_follows"]')
    dave = pg.locator('.source[data-source="drive:fake-dave-folder"]')
    dave.locator('[data-act="unfollow"]').click()
    expect(dave).to_have_count(0)
    pg.locator('.source[data-source="drive:fake-bob-folder"] [data-act="check"]').click()
    expect(pg.locator('.source[data-source="drive:fake-bob-folder"]')).to_contain_text("synced just now")
    run.shot("09-follows-signed-in")

    print("archive: back up now, a source vanishes, the archive view keeps its links")
    expect(pg.locator("#backup-status")).to_contain_text("Last backup")
    pg.click("#backup-now")
    expect(pg.locator("#backup-status")).to_contain_text("Last backup just now", timeout=10000)
    assert pg.evaluate("async () => (await window.troveNet.backend.owner.listPrivate()).some(f => f.name === 'archive.jsonl.gz')")
    pg.evaluate("""async () => {
      const { backend, engine } = window.troveNet;
      backend.folders.delete('fake-carol-folder');
      engine.policy.vanishAfterMs = 0;
      await engine.checkNow('drive:fake-carol-folder');
      await engine.checkNow('drive:fake-carol-folder');
    }""")
    expect(pg.locator('.source[data-source="drive:fake-carol-folder"]')).to_contain_text("folder gone")
    pg.click('h1 a[data-nav=""]')
    osm = "https://www.openstreetmap.org/"
    expect(run.card(nethack)).to_be_visible()
    expect(run.card(osm)).to_have_count(0)
    pg.select_option("#view-select", "archive")
    expect(run.card(osm).locator(".gone-mark")).to_have_text("source vanished")
    expect(run.card(nethack).locator(".gone-mark")).to_have_count(0)
    run.shot("10-archive-view")
    pg.select_option("#view-select", "live")
    expect(run.card(osm)).to_have_count(0)

    if run.shots:
        print("phone width")
        pg.set_viewport_size(PHONE)
        pg.evaluate("() => window.troveNet.own().flush()")
        pg.goto(run.base + "/net/?backend=fake")
        expect(run.card(nethack)).to_be_visible(timeout=10000)
        run.shot("11-phone-root")
        pg.click('a[data-nav="/_follows"]')
        run.shot("12-phone-follows")
        pg.click("#share-btn")
        run.shot("13-phone-share")


def main():
    root = sys.argv[1]
    shots = sys.argv[2] if len(sys.argv) > 2 else None
    if shots:
        os.makedirs(shots, exist_ok=True)
    srv, base = serve(root)
    try:
        with sync_playwright() as p:
            browser = p.chromium.launch(headless=True)
            run = Run(browser, base, shots)
            check(run)
            browser.close()
    finally:
        srv.shutdown()
    if run.problems:
        print("FAIL: console errors or CSP violations:\n  " + "\n  ".join(run.problems))
        sys.exit(1)
    print("PASS")


if __name__ == "__main__":
    main()
