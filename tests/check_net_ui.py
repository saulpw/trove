#!/usr/bin/env python3
"""Headless check of the networked app (/net/) on the fake backend.

Serves _build as Netlify would (netlify.toml's headers and 200 rewrites),
then drives Chromium through:
signed-out follow, cold-start progress, connect, vote (root and tag page),
save, the share panel and encryption rotation, the Google block notice, the
bookmarklet popup add (with follows' tags in autocomplete, and a lapsed
token reconnected), unfollow, unsent changes surviving a reload (restored
from the queue, or sent by keepalive as the page closes), a
vocabulary follow, "treat as..." aliases, alias suggestions, source
nicknames, a lapsed token stalling saves until Reconnect, the unsent count
beside the account (live; a click uploads then compacts, or reconnects first), sign-out (seen by every open tab), and the community archive (back up now, a vanished source kept
in the archive view).  Also checks the built TAGS.md vocabulary file.
Checks the CSP header on every /net/ page, and fails on any CSP violation or page error.  With an output
directory, saves desktop and phone screenshots there.

usage: check_net_ui.py BUILD_DIR [SCREENSHOT_DIR]
"""

import functools
import gzip
import http.server
import json
import os
import re
import sys
import threading
import tomllib

from playwright.sync_api import expect, sync_playwright

DESKTOP = {"width": 1280, "height": 900}
PHONE = {"width": 390, "height": 844}


NETLIFY_TOML = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "netlify.toml")


def netlify_rules():
    """netlify.toml's [[headers]] and 200 [[redirects]], so the test server serves what Netlify would."""
    with open(NETLIFY_TOML, "rb") as f:
        conf = tomllib.load(f)
    pattern = lambda p: re.compile("^" + re.escape(p).replace(r"\*", ".*") + "$")
    headers = [(pattern(h["for"]), h["values"]) for h in conf.get("headers", [])]
    rewrites = [(pattern(r["from"]), r["to"]) for r in conf.get("redirects", []) if r.get("status") == 200]
    return headers, rewrites


def serve(root, port=0):
    headers, rewrites = netlify_rules()

    class Handler(http.server.SimpleHTTPRequestHandler):
        def log_message(self, format: str, *args: object) -> None:
            del format, args

        def send_head(self):
            path = self.path.split("?")[0]
            self.netlify_headers = [v for p, v in headers if p.match(path)]
            if not os.path.isfile(os.path.join(root, path.lstrip("/"))):
                to = next((to for p, to in rewrites if p.match(path)), None)
                if to:
                    self.path = to
            return super().send_head()

        def end_headers(self):
            for values in getattr(self, "netlify_headers", []):
                for k, v in values.items():
                    self.send_header(k, v)
            super().end_headers()

    srv = http.server.ThreadingHTTPServer(("127.0.0.1", port), functools.partial(Handler, directory=root))
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    return srv, f"http://127.0.0.1:{srv.server_address[1]}"


def csp_of(text):
    return {d.split()[0]: d.split()[1:] for d in (part.strip() for part in text.split(";")) if d}


class Run:
    def __init__(self, browser, base, shots):
        self.base, self.shots, self.problems = base, shots, []
        self.ctx = browser.new_context(viewport=DESKTOP)
        self.ctx.grant_permissions(["clipboard-read", "clipboard-write"], origin=base)
        self.ctx.on("page", self.watch)
        self.page = self.ctx.new_page()

    def watch(self, page):
        page.on("console", lambda m: self.problems.append(f"{m.text!r} at {m.location.get('url')}") if "Content Security Policy" in m.text or m.type == "error" else None)
        page.on("pageerror", lambda e: self.problems.append(f"pageerror: {e}"))

    def shot(self, name, page=None):
        if self.shots:
            (page or self.page).screenshot(path=os.path.join(self.shots, f"{name}.png"), full_page=True)

    def own(self, expr):
        return self.page.evaluate(f"() => {{ const o = window.troveNet.own(); return {expr}; }}")

    def card(self, url):
        return self.page.locator(f'.link[data-url="{url}"]')


def check_csp(run):
    print("CSP header from netlify.toml on every /net/ page; no meta CSP")
    want = next(v for p, v in netlify_rules()[0] if p.match("/net/"))["Content-Security-Policy"]
    for path in ["/net/", "/net/games/retro", "/net/add", "/net/privacy", "/net/terms"]:
        res = run.page.goto(run.base + path + "?backend=fake")
        assert res.ok, path
        assert res.headers.get("content-security-policy") == want, path
        assert run.page.locator('meta[http-equiv="Content-Security-Policy"]').count() == 0, path
    csp = csp_of(want)
    assert csp["default-src"] == ["'none'"] and csp["object-src"] == ["'none'"] and csp["base-uri"] == ["'none'"], csp
    assert not any("'unsafe" in s for d in csp.values() for s in d), "no unsafe-inline or unsafe-eval"
    assert "https://accounts.google.com/gsi/client" in csp["script-src"]
    assert not any("usercontent" in s for s in csp["connect-src"])
    expect(run.page.locator("h2")).to_contain_text("Terms of use")
    run.page.goto(run.base + "/net/privacy?backend=fake")
    run.shot("00-privacy")


def check(run):
    pg = run.page
    check_csp(run)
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
    assert run.own("o.records().some(r => r.type === 'save' && r.url === %r && r.via === 'drive')" % pico)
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
    popup.locator("#add-tags").press_sequentially("roguel")
    expect(popup.locator("#add-suggest")).to_contain_text("roguelike")
    popup.fill("#add-tags", "help docs")
    run.shot("08-add-popup", popup)
    popup.evaluate("() => window.troveAdd.backend.owner.expire()")
    popup.click("#add-submit")
    expect(popup.locator("#add-reconnect")).to_be_visible(timeout=10000)
    expect(popup.locator("#add-status")).to_contain_text("sign-in needed")
    with popup.expect_event("close", timeout=10000):
        popup.click("#add-reconnect")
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

    print("nickname a source inline")
    alice = pg.locator('.source[data-source="drive:fake-alice-folder"]')
    alice.locator('button[data-act="rename"]').click()
    pg.keyboard.type("alice")
    pg.keyboard.press("Enter")
    expect(alice.locator(".source-name")).to_have_text("alice")
    expect(alice).to_contain_text("fake-alice-folder")
    assert run.own("o.names().get('drive:fake-alice-folder')") == "alice"
    pg.click('h1 a[data-nav=""]')
    expect(run.card(nethack)).to_contain_text("via alice, fake-bob-folder")

    print("follow a vocabulary link; its aliases apply")
    pg.click('a[data-nav="/_follows"]')
    pg.click('#demo-follows a:text-is("fake-vocab-folder")')
    assert pg.input_value("#follow-input").endswith("&vocab=1")
    pg.click('#follow-form button[type="submit"]')
    vocab = pg.locator('.source[data-source="drive:fake-vocab-folder"]')
    expect(vocab).to_contain_text("vocabulary")
    pg.evaluate("() => window.troveNet.own().flush()")
    pg.goto(run.base + "/net/_follows?backend=fake")
    expect(vocab).to_contain_text("1/1 files", timeout=10000)
    pg.goto(run.base + "/net/roguelikes?backend=fake")
    expect(run.card(nethack)).to_be_visible(timeout=10000)
    expect(run.card(brogue)).to_be_visible()

    print("treat as: keep a tag as itself, then remove the choice")
    run.card(nethack).locator('.tag[data-tag="roguelike"]').hover()
    run.card(nethack).locator('[data-act="treat-as"][data-tag="roguelike"]').click()
    panel = pg.locator("#alias-panel")
    expect(panel.locator("#alias-title")).to_have_text("Treat roguelike as…")
    expect(panel.locator(".alias-state")).to_contain_text("vocabulary fake-vocab-folder")
    panel.locator('[data-act="alias-keep"]').click()
    expect(pg.locator("#links .empty")).to_be_visible()
    expect(panel.locator(".alias-state")).to_have_text("kept as itself (your choice)")
    panel.locator('[data-act="alias-clear"]').click()
    expect(run.card(nethack)).to_be_visible()
    pg.click("#alias-close")

    print("treat as: a new target typed in")
    pg.goto(run.base + "/net/?backend=fake")
    archive = "https://archive.org/"
    expect(run.card(archive)).to_be_visible(timeout=10000)
    run.card(archive).locator('.tag[data-tag="archive"]').hover()
    run.card(archive).locator('[data-act="treat-as"][data-tag="archive"]').click()
    panel.locator(".alias-other").fill("library")
    panel.locator('[data-act="alias-save"]').click()
    expect(panel.locator("#alias-status")).to_contain_text("archive now also shows under library")
    assert run.own("o.records().some(r => r.type === 'alias' && r.from === 'archive' && r.to === 'library' && r.v === 1)")
    pg.click("#alias-close")

    print("suggestions panel: accept a follow's alias")
    pg.click("#aliases-btn")
    maps = panel.locator('.alias-group[data-from="maps"]')
    expect(maps).to_contain_text("fake-bob-folder maps it")
    expect(panel.locator('.alias-group[data-from="archive"]')).to_contain_text("library (your alias)")
    run.shot("10-alias-suggestions")
    maps.locator('input[value="geography"]').check()
    maps.locator('[data-act="alias-save"]').click()
    expect(panel.locator('.alias-group[data-from="maps"]')).to_contain_text("geography (your alias)")
    pg.click("#alias-close")
    pg.evaluate("() => window.troveNet.own().flush()")
    pg.goto(run.base + "/net/geography?backend=fake")
    expect(run.card("https://www.openstreetmap.org/")).to_be_visible(timeout=10000)
    pg.goto(run.base + "/net/library?backend=fake")
    expect(run.card(archive)).to_be_visible(timeout=10000)
    pg.click('a[data-nav="/_follows"]')
    run.shot("11-follows-nicknamed")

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
    run.shot("12-archive-view")
    pg.select_option("#view-select", "live")
    expect(run.card(osm)).to_have_count(0)

    if run.shots:
        print("phone width")
        pg.set_viewport_size(PHONE)
        pg.evaluate("() => window.troveNet.own().flush()")
        pg.goto(run.base + "/net/?backend=fake")
        expect(run.card(nethack)).to_be_visible(timeout=10000)
        run.shot("13-phone-root")
        pg.click('a[data-nav="/_follows"]')
        run.shot("14-phone-follows")
        pg.click("#share-btn")
        run.shot("15-phone-share")
        pg.click("#share-close")
        pg.click("#aliases-btn")
        run.shot("16-phone-aliases")
        pg.click("#alias-close")
        pg.set_viewport_size(DESKTOP)

    print("unsent changes survive a reload: kept on the device, written after reopening")
    votes = "o.records().filter(r => r.type === 'vote').length"
    no_keepalive = "() => { window.troveNet.backend.owner.keepaliveOff = true; }"

    def reopen(url):
        pg.goto(url)
        expect(run.card(nethack)).to_be_visible(timeout=10000)
        pg.wait_for_function("() => window.troveNet.own()")

    reopen(run.base + "/net/?backend=fake")
    before = run.own(votes)
    pg.evaluate(no_keepalive)
    run.card(nethack).locator('[data-act="up"]').click()
    assert run.own("o.pending()") == 1
    pg.wait_for_timeout(300)
    reopen(run.base + "/net/?backend=fake")
    assert run.own("o.pending()") == 1, "restored, waiting out the idle time"
    assert run.own(votes) == before + 1
    pg.evaluate(no_keepalive)
    reopen(run.base + "/net/?backend=fake&idle=500")
    pg.wait_for_function("() => window.troveNet.own().pending() === 0", timeout=10000)
    assert pg.evaluate("() => window.troveNet.backend.calls.some(c => c.op === 'write')"), "written by this page"
    reopen(run.base + "/net/?backend=fake")
    assert run.own("o.pending()") == 0 and run.own(votes) == before + 1, "in Drive"

    print("a closing tab uploads by keepalive what it encoded ahead")
    run.card(nethack).locator('[data-act="up"]').click()
    pg.wait_for_timeout(300)
    reopen(run.base + "/net/?backend=fake")
    assert run.own("o.pending()") == 0 and run.own(votes) == before + 2

    print("the token lapses: saving stalls visibly, then Reconnect sends what waited")
    reopen(run.base + "/net/?backend=fake&idle=500")
    expect(run.card(archive)).to_be_visible(timeout=10000)
    pg.evaluate("() => window.troveNet.backend.owner.expire()")
    writes = "() => window.troveNet.backend.calls.filter(c => c.op === 'write').length"
    run.card(archive).locator('[data-act="up"]').click()
    expect(pg.locator("#reconnect-btn")).to_be_visible(timeout=10000)
    expect(pg.locator("#notice")).to_contain_text("sign-in needed: 1 unsaved change is kept on this device and will upload after you reconnect")
    sent = pg.evaluate(writes)
    run.card(archive).locator('[data-act="up"]').click()
    pg.wait_for_timeout(3000)
    assert pg.evaluate(writes) == sent, "no blind retry while stalled"
    expect(pg.locator("#notice")).to_contain_text("2 unsaved changes are kept on this device")
    run.shot("17-reconnect")
    pg.click("#reconnect-btn")
    expect(pg.locator("#reconnect-btn")).to_be_hidden(timeout=10000)
    expect(pg.locator("#notice")).to_be_hidden()
    assert run.own("o.pending()") == 0

    print("the unsent count beside the account: live, and a click uploads then consolidates")
    reopen(run.base + "/net/?backend=fake")
    count = pg.locator("#pending-btn")
    expect(count).to_have_text("· synced")
    assert count.get_attribute("title") == "Upload now and consolidate"
    assert count.get_attribute("aria-label") == "Synced: upload now and consolidate"
    run.card(nethack).locator('[data-act="up"]').click()
    expect(count).to_have_text("· 1 unsent")
    assert count.get_attribute("aria-label") == "1 unsent change: upload now and consolidate"
    run.shot("18-unsent")
    calls = pg.evaluate("() => window.troveNet.backend.calls.length")
    pg.evaluate("() => { window.troveNet.backend.latencyMs = 400; }")
    count.click()
    expect(count).to_have_text("· uploading…")
    expect(count).to_be_disabled()
    expect(count).to_have_text("· synced", timeout=10000)
    pg.evaluate("() => { window.troveNet.backend.latencyMs = 150; }")
    assert run.own("o.pending()") == 0
    writes = pg.evaluate(f"() => window.troveNet.backend.calls.slice({calls}).filter(c => c.op === 'write').map(c => c.target)")
    device = run.own("o.device")
    assert device in writes and "snapshot" in writes and writes.index(device) < writes.index("snapshot"), writes
    assert pg.evaluate("async () => (await window.troveNet.backend.owner.listPublished()).map(f => f.kind)") == ["snapshot"]
    assert all(k != "ops" for k in pg.evaluate("async () => (await window.troveNet.backend.owner.listPrivate()).map(f => f.kind)"))

    print("a click on the count while the sign-in has lapsed goes through Reconnect")
    reopen(run.base + "/net/?backend=fake&idle=500")
    expect(run.card(archive)).to_be_visible(timeout=10000)
    pg.evaluate("() => window.troveNet.backend.owner.expire()")
    run.card(archive).locator('[data-act="up"]').click()
    expect(pg.locator("#reconnect-btn")).to_be_visible(timeout=10000)
    expect(count).to_have_text("· 1 unsent")
    count.click()
    expect(pg.locator("#reconnect-btn")).to_be_hidden(timeout=10000)
    expect(count).to_have_text("· synced")
    expect(pg.locator("#notice")).to_be_hidden()

    print("sign out: back to read-only, nothing of the account left on the page")
    pg.click('h1 a[data-nav=""]')
    expect(run.card(nethack)).to_be_visible(timeout=10000)
    other = run.ctx.new_page()
    other.goto(pg.url)
    expect(other.locator("#account")).to_be_visible(timeout=10000)
    pg.click("#signout-btn")
    for tab in (pg, other):
        expect(tab.locator("#readonly-note")).to_be_visible(timeout=10000)
        expect(tab.locator("#connect-btn")).to_be_visible()
        expect(tab.locator("#account")).to_be_hidden()
        expect(tab.locator("#links .link")).to_have_count(0)
    assert pg.evaluate("() => JSON.parse(localStorage.getItem('trove-net-fake:trove-net-follow-tags') || '[]').length === 0")


def check_vocab(root):
    print("TAGS.md vocabulary file")
    with gzip.open(os.path.join(root, "net", "vocab", "trove.jsonl.gz"), "rt") as f:
        recs = [json.loads(line) for line in f if line.strip()]
    assert recs and all(r["type"] == "alias" and r["v"] == 1 for r in recs), recs[:3]
    assert {"from": "open-source", "to": "oss"}.items() <= next(r for r in recs if r["from"] == "open-source").items()


def main():
    root = sys.argv[1]
    shots = sys.argv[2] if len(sys.argv) > 2 else None
    if shots:
        os.makedirs(shots, exist_ok=True)
    check_vocab(root)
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
