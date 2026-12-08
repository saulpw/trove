#!/usr/bin/env python3
"""Headless check of the Drive-backed app on the fake backend.

Serves _build as Netlify would (netlify.toml's headers and 200 rewrites),
then drives Chromium through:
signed-out follow, cold-start progress, connect, vote (root and tag page),
save, the follow link and encryption rotation in settings, the Google block notice, the
bookmarklet panel handing off to the /_submit popup, /_submit's login link, unfollow, unsent changes surviving a reload (restored
from the queue, or sent by keepalive as the page closes), a
vocabulary follow, "treat as..." aliases, alias suggestions, source
nicknames, a lapsed token stalling saves until Reconnect, the unsent count
beside the account (live; a click uploads then compacts, or reconnects first), sign-out (seen by every open tab), and the community archive (back up now, a vanished source kept
in the archive view).  Also checks the built TAGS.md vocabulary file.
Checks the CSP header on every page, and fails on any CSP violation or page error.  With an output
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
    print("CSP header from netlify.toml on every page; no meta CSP")
    want = next(v for p, v in netlify_rules()[0] if p.match("/"))["Content-Security-Policy"]
    for path in ["/", "/games/retro", "/_submit", "/_help", "/_privacy"]:
        res = run.page.goto(run.base + path + "?backend=fake")
        assert res.ok, path
        assert res.headers.get("content-security-policy") == want, path
        assert run.page.locator('meta[http-equiv="Content-Security-Policy"]').count() == 0, path
    csp = csp_of(want)
    assert csp["default-src"] == ["'none'"] and csp["object-src"] == ["'none'"] and csp["base-uri"] == ["'none'"], csp
    assert not any("'unsafe" in s for d in csp.values() for s in d), "no unsafe-inline or unsafe-eval"
    assert "https://accounts.google.com/gsi/client" in csp["script-src"]
    assert not any("usercontent" in s for s in csp["connect-src"])


def check(run):
    pg = run.page
    check_csp(run)
    pg.goto(run.base + "/?backend=fake")
    expect(pg.locator("#connect-btn")).to_have_text("login")
    run.shot("01-empty-signed-out")

    print("follow while signed out")
    pg.click('a[data-nav="/_settings"]')
    expect(pg.locator("#profile-login")).to_be_visible()
    expect(pg.locator("#name-form")).to_be_hidden()
    for name in ["fake-alice-folder", "fake-bob-folder", "fake-carol-folder", "fake-dave-folder"]:
        pg.click(f'#demo-follows a:text-is("{name}")')
        pg.click('#follow-form button[type="submit"]')
    expect(pg.locator(".source")).to_have_count(4)
    expect(pg.locator("#progress-bar")).to_be_visible()
    run.shot("02-follows-cold-start")
    expect(pg.locator("#progress-bar")).to_be_hidden(timeout=20000)
    expect(pg.locator("#progress")).to_have_class("idle")
    pg.click("#progress")
    expect(pg.locator("#status-list")).to_contain_text("fake-carol-folder: downloaded 1 file")
    pg.click("#status-close")
    expect(pg.locator("#status-panel")).to_be_hidden()
    run.shot("03-follows-synced")

    print("root page signed out: via and score, a vote kept in the browser")
    pg.click('h1 a[data-nav=""]')
    nethack = "https://www.nethack.org/"
    expect(run.card(nethack)).to_contain_text("via fake-alice-folder, fake-bob-folder")
    expect(run.card(nethack).locator(".rating-value")).to_have_text("2")
    pico = "https://www.lexaloffle.com/pico-8.php"
    expect(run.card(pico)).to_contain_text("via fake-bob-folder")
    run.card(nethack).locator('[data-act="up"]').click()
    expect(run.card(nethack).locator(".rating-value")).to_have_text("3")
    expect(run.card(nethack).locator(".vote-up")).to_have_class("net-act vote-up on")

    print("login chooser: the Nextcloud forms check their input, and the password leaves the page")
    pg.click("#connect-btn")
    expect(pg.locator("#login-panel")).to_be_visible()
    expect(pg.locator("#nc-login")).to_be_hidden()
    pg.click("#login-nc")
    expect(pg.locator("#nc-security-wrap")).to_be_hidden()
    pg.click("#nc-popup")
    expect(pg.locator("#login-status")).to_contain_text("Type the address of your Nextcloud")
    pg.fill("#nc-server", "cloud.example.com/index.php/apps/files/")
    expect(pg.locator("#nc-security")).to_have_attribute("href", "https://cloud.example.com/index.php/settings/user/security")
    pg.click('#nc-pasted button[type="submit"]')
    assert pg.evaluate("() => document.getElementById('nc-login-name').validity.valueMissing"), "login name required"
    pg.fill("#nc-login-name", "pat")
    pg.fill("#nc-password", "secret-app-password")
    run.shot("03a-login-chooser")
    pg.click('#nc-pasted button[type="submit"]')
    expect(pg.locator("#login-status")).to_have_text("The demo has no Nextcloud login.")
    assert pg.input_value("#nc-password") == "", "the password field is cleared on submit"
    assert "secret-app-password" not in pg.content()

    print("login; local follows and votes move into the own trove")
    pg.click("#login-google")
    expect(pg.locator("#login-panel")).to_be_hidden()
    expect(pg.locator("#account")).to_have_text("me@example.com")
    expect(pg.locator("#connect-btn")).to_be_hidden()
    assert run.own("o.follows().length") == 4, "follows moved into Drive"
    pg.click("#progress")
    for step in ["login: started from a click", "login: reading your trove", "login: logged in"]:
        expect(pg.locator("#status-list")).to_contain_text(step)
    pg.keyboard.press("Escape")
    expect(pg.locator("#status-panel")).to_be_hidden()
    expect(run.card(nethack).locator(".vote-up")).to_have_class("net-act vote-up on")
    expect(run.card(nethack).locator(".rating-value")).to_have_text("3")

    print("save")
    assert run.own("o.records().some(r => r.type === 'vote' && r.url === %r && r.tag === '' && r.v === 1)" % nethack)
    run.card(pico).locator('[data-act="save"]').click()
    expect(run.card(pico).locator('[data-act="edit"]')).to_be_visible()
    expect(run.card(pico)).not_to_contain_text("yours")
    assert run.own("o.records().some(r => r.type === 'save' && r.url === %r && r.via === 'drive')" % pico)
    run.shot("04-root-signed-in")

    print("show my links: only what the owner holds, not what they only voted on")
    pg.select_option("#owner-select", "mine")
    expect(run.card(pico)).to_be_visible()
    expect(run.card(nethack)).to_have_count(0)
    pg.select_option("#owner-select", "all")
    expect(run.card(nethack)).to_be_visible()
    pg.select_option("#sort-select", "alpha")
    pg.reload()
    expect(run.card(nethack)).to_be_visible(timeout=10000)
    expect(pg.locator("#sort-select")).to_have_value("alpha")
    expect(pg.locator("#owner-select")).to_have_value("all")
    pg.select_option("#sort-select", "score")

    print("edit writes only the changed fields; delete removes only the own copy")
    expect(run.card(nethack).locator('[data-act="edit"]')).to_have_count(0)
    run.card(pico).locator('[data-act="edit"]').click()
    form = run.card(pico).locator(".edit-form")
    form.locator('[data-field="title"]').fill("PICO-8")
    form.locator('[data-field="tags"]').fill("games Fantasy")
    run.shot("04a-editing")
    form.locator('[data-act="edit-save"]').click()
    expect(run.card(pico).locator(".title")).to_have_text("PICO-8")
    edit = run.own("o.records().filter(r => r.type === 'link' && r.url === %r).map(r => JSON.stringify([Object.keys(r).sort(), r.title, r.tags]))" % pico)
    assert edit == [json.dumps([["id", "tags", "title", "ts", "type", "url"], "PICO-8", "games fantasy"], separators=(",", ":"))], edit
    run.card(pico).locator('[data-act="edit"]').click()
    run.card(pico).locator('[data-field="title"]').press("Escape")
    expect(run.card(pico).locator(".edit-form")).to_have_count(0)
    pg.once("dialog", lambda d: d.accept())
    run.card(pico).locator('[data-act="delete"]').click()
    expect(run.card(pico).locator('[data-act="edit"]')).to_have_count(0)
    expect(run.card(pico)).to_contain_text("via fake-bob-folder")
    assert run.own("o.records().some(r => r.type === 'delete' && r.url === %r)" % pico)

    print("tag page: votes go to every active tag")
    pg.evaluate("() => window.troveNet.own().flush()")
    pg.goto(run.base + "/games/roguelike?backend=fake")
    brogue = "https://brogue.dev/"
    # the cached cards show before the background login ends; votes here go to the own trove
    expect(pg.locator("#account")).to_have_text("me@example.com", timeout=10000)
    expect(run.card(brogue)).to_be_visible()
    run.card(brogue).locator('[data-act="down"]').click()
    expect(run.card(brogue)).to_be_hidden()
    expect(pg.locator("#link-count")).to_contain_text("1 hidden")
    votes = run.own("o.records().filter(r => r.type === 'vote' && r.url === %r).map(r => r.tag + r.v).sort()" % brogue)
    assert votes == ["games-1", "roguelike-1"], votes
    run.shot("05-tag-page")

    print("follow link and encryption rotation in settings")
    pg.click('a[data-nav="/_settings"]')
    link = pg.input_value("#my-follow-link")
    assert "#follow=fake-published-folder" in link, link
    pg.click("#my-follow-copy")
    expect(pg.locator("#share-status")).to_have_text("Copied.")
    pg.check("#share-encrypt")
    expect(pg.locator("#share-rotate-go")).to_be_visible()
    run.shot("06-share-panel")
    pg.click("#share-rotate-go")
    expect(pg.locator("#share-status")).to_have_text("Moved.", timeout=10000)
    rotated = pg.input_value("#my-follow-link")
    assert rotated != link and "." in rotated.split("#follow=")[1], rotated
    pg.go_back()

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

    print("bookmarklet panel: Add opens /_submit, which saves to Drive and closes")
    href = pg.get_attribute("#bookmarklet", "href")
    assert href.startswith("javascript:"), href
    other = run.ctx.new_page()
    other.goto(run.base + "/_help.html")
    other.evaluate(href[len("javascript:"):])
    expect(other.locator("#trove-bookmarklet-widget")).to_be_attached()
    other.keyboard.type("help docs")
    run.shot("08-bookmarklet-panel", other)
    with other.expect_popup() as info:
        other.keyboard.press("Enter")
    popup = info.value
    if not popup.is_closed():
        popup.wait_for_event("close", timeout=10000)
    expect(other.locator("#trove-bookmarklet-widget")).to_have_count(0)
    other.close()
    pg.click('h1 a[data-nav=""]')
    added = run.card(run.base + "/_help.html")
    expect(added.locator('[data-act="edit"]')).to_be_visible(timeout=10000)
    expect(added.locator('.tag[data-tag="docs"]')).to_be_visible()

    print("/_submit logged out: the login link saves the link")
    fresh = run.ctx.browser.new_context(viewport=DESKTOP)
    sub = fresh.new_page()
    run.watch(sub)
    sub.goto(run.base + "/_submit?backend=fake&url=https%3A%2F%2Fexample.com%2F&tags=x")
    expect(sub.locator("#login")).to_be_visible(timeout=10000)
    run.shot("08b-submit-login", sub)
    sub.click("#login")
    expect(sub.locator("#status")).to_contain_text("Added!", timeout=10000)
    expect(sub.locator("#login")).to_be_hidden()
    fresh.close()

    print("unfollow")
    pg.click('a[data-nav="/_settings"]')
    dave = pg.locator('.source[data-source="drive:fake-dave-folder"]')
    dave.locator('[data-act="unfollow"]').click()
    expect(dave).to_have_count(0)
    run.shot("09-follows-signed-in")

    print("nickname a source inline")
    alice = pg.locator('.source[data-source="drive:fake-alice-folder"]')
    alice.locator('button[data-act="rename"]').click()
    pg.keyboard.type("alice")
    pg.keyboard.press("Enter")
    expect(alice.locator(".source-name")).to_have_text("alice")
    expect(alice).not_to_contain_text("fake-alice-folder")
    assert run.own("o.names().get('drive:fake-alice-folder')") == "alice"
    pg.click("#progress")
    expect(pg.locator("#status-list")).to_contain_text("alice: downloaded 1 file")
    expect(pg.locator("#status-list")).not_to_contain_text("fake-alice-folder")
    pg.click("#status-close")
    assert " · " not in pg.inner_text("#progress-label"), "no age on the bar"
    pg.click('h1 a[data-nav=""]')
    expect(run.card(nethack)).to_contain_text("via alice, fake-bob-folder")

    print("opening a vocabulary follow link follows it at once; its aliases apply")
    pg.click('a[data-nav="/_settings"]')
    expect(pg.locator("#my-follow-link")).to_have_value(re.compile(r"#follow="))
    pg.fill("#name-input", "  Me   Myself ")
    pg.press("#name-input", "Enter")
    expect(pg.locator("#name-input")).to_have_value("Me Myself")
    assert run.own("o.records().some(r => r.type === 'profile' && r.field === 'name' && r.value === 'Me Myself')")
    pg.goto(run.base + "/?backend=fake#follow=fake-vocab-folder&vocab=1")
    expect(pg.locator("#notice")).to_have_text("Followed fake-vocab-folder.")
    vocab = pg.locator('.source[data-source="drive:fake-vocab-folder"]')
    expect(vocab).to_contain_text("stop applying tag aliases")
    pg.evaluate("() => window.troveNet.own().flush()")
    pg.goto(run.base + "/_settings?backend=fake")
    pg.click("#progress")
    expect(pg.locator("#status-list")).to_contain_text("fake-vocab-folder: downloaded 1 file", timeout=10000)
    pg.click("#status-close")
    pg.goto(run.base + "/roguelikes?backend=fake")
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
    pg.goto(run.base + "/?backend=fake")
    archive = "https://archive.org/"
    expect(run.card(archive)).to_be_visible(timeout=10000)
    run.card(archive).locator('.tag[data-tag="archive"]').hover()
    run.card(archive).locator('[data-act="treat-as"][data-tag="archive"]').click()
    panel.locator(".alias-other").fill("library")
    panel.locator('[data-act="alias-save"]').click()
    expect(panel.locator("#alias-status")).to_contain_text("archive now also shows under library")
    assert run.own("o.records().some(r => r.type === 'alias' && r.from === 'archive' && r.to === 'library' && r.v === 1)")
    pg.click("#alias-close")

    print("aliases in settings: accept a follow's alias")
    pg.click('a[data-nav="/_settings"]')
    section = pg.locator("#settings-aliases")
    maps = section.locator('.alias-group[data-from="maps"]')
    expect(maps).to_contain_text("fake-bob-folder maps it")
    expect(section.locator('.alias-group[data-from="archive"]')).to_contain_text("library (your alias)")
    maps.scroll_into_view_if_needed()
    run.shot("10-alias-suggestions")
    maps.locator('input[value="geography"]').check()
    maps.locator('[data-act="alias-save"]').click()
    expect(pg.locator("#aliases-status")).to_contain_text("maps now also shows under")
    expect(section.locator('.alias-group[data-from="maps"]')).to_contain_text("geography (your alias)")
    pg.evaluate("() => window.troveNet.own().flush()")
    pg.goto(run.base + "/geography?backend=fake")
    expect(run.card("https://www.openstreetmap.org/")).to_be_visible(timeout=10000)
    pg.goto(run.base + "/library?backend=fake")
    expect(run.card(archive)).to_be_visible(timeout=10000)
    pg.click('a[data-nav="/_settings"]')
    run.shot("11-follows-nicknamed")

    print("archive: back up now, a source vanishes, the archive view keeps its links")
    pg.evaluate("() => window.troveNet.backup()")
    pg.click("#progress")
    expect(pg.locator("#status-list")).to_contain_text("backup: 4 sources", timeout=10000)
    pg.click("#status-close")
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
        pg.goto(run.base + "/?backend=fake")
        expect(run.card(nethack)).to_be_visible(timeout=10000)
        run.shot("13-phone-root")
        pg.click('a[data-nav="/_settings"]')
        run.shot("14-phone-follows")
        pg.locator("#settings-aliases").scroll_into_view_if_needed()
        run.shot("16-phone-aliases")
        pg.set_viewport_size(DESKTOP)

    print("unsent changes survive a reload: kept on the device, written after reopening")
    votes = "o.records().filter(r => r.type === 'vote').length"
    no_keepalive = "() => { window.troveNet.backend.owner.keepaliveOff = true; }"

    def reopen(url):
        pg.goto(url)
        expect(run.card(nethack)).to_be_visible(timeout=10000)
        pg.wait_for_function("() => window.troveNet?.own()")

    reopen(run.base + "/?backend=fake")
    expect(pg.locator("#account")).to_have_text("me@example.com", timeout=10000)
    pg.wait_for_timeout(1500)
    reads = pg.evaluate("() => window.troveNet.backend.calls.filter(c => c.op === 'read').length")
    assert reads == 0, f"a reload with a remembered login downloads nothing it has cached ({reads} reads)"
    before = run.own(votes)
    pg.evaluate(no_keepalive)
    run.card(nethack).locator('[data-act="up"]').click()
    assert run.own("o.pending()") == 1
    pg.wait_for_timeout(300)
    reopen(run.base + "/?backend=fake")
    assert run.own("o.pending()") == 1, "restored, waiting out the idle time"
    assert run.own(votes) == before + 1
    pg.evaluate(no_keepalive)
    reopen(run.base + "/?backend=fake&idle=500")
    pg.wait_for_function("() => window.troveNet.own().pending() === 0", timeout=10000)
    assert pg.evaluate("() => window.troveNet.backend.calls.some(c => c.op === 'write')"), "written by this page"
    reopen(run.base + "/?backend=fake")
    assert run.own("o.pending()") == 0 and run.own(votes) == before + 1, "in Drive"

    print("a closing tab uploads by keepalive what it encoded ahead")
    run.card(nethack).locator('[data-act="up"]').click()
    pg.wait_for_timeout(300)
    reopen(run.base + "/?backend=fake")
    assert run.own("o.pending()") == 0 and run.own(votes) == before + 2

    print("the token lapses: saving stalls visibly, then login sends what waited")
    reopen(run.base + "/?backend=fake&idle=500")
    expect(run.card(archive)).to_be_visible(timeout=10000)
    pg.evaluate("() => window.troveNet.backend.owner.expire()")
    writes = "() => window.troveNet.backend.calls.filter(c => c.op === 'write').length"
    run.card(archive).locator('[data-act="up"]').click()
    expect(pg.locator("#connect-btn")).to_be_visible(timeout=10000)
    expect(pg.locator("#notice")).to_contain_text("Login expired; 1 unsaved.")
    sent = pg.evaluate(writes)
    run.card(archive).locator('[data-act="up"]').click()
    pg.wait_for_timeout(3000)
    assert pg.evaluate(writes) == sent, "no blind retry while stalled"
    expect(pg.locator("#notice")).to_contain_text("Login expired; 2 unsaved.")
    run.shot("17-reconnect")
    pg.click("#connect-btn")
    expect(pg.locator("#connect-btn")).to_be_hidden(timeout=10000)
    expect(pg.locator("#notice")).to_be_hidden()
    assert run.own("o.pending()") == 0

    print("the unsent count beside the account: live, and a click uploads then consolidates")
    reopen(run.base + "/?backend=fake")
    count = pg.locator("#pending-btn")
    expect(count).to_be_hidden()
    run.card(nethack).locator('[data-act="up"]').click()
    expect(count).to_have_text("1 unsent")
    run.shot("18-unsent")
    calls = pg.evaluate("() => window.troveNet.backend.calls.length")
    pg.evaluate("() => { window.troveNet.backend.latencyMs = 400; }")
    count.click()
    expect(count).to_be_hidden()
    expect(pg.locator("#progress-label")).to_have_text("upload: sending 1 changes…")
    expect(pg.locator("#progress-label")).to_contain_text("upload: done", timeout=10000)
    pg.evaluate("() => { window.troveNet.backend.latencyMs = 150; }")
    assert run.own("o.pending()") == 0
    writes = pg.evaluate(f"() => window.troveNet.backend.calls.slice({calls}).filter(c => c.op === 'write').map(c => c.target)")
    device = run.own("o.device")
    assert device in writes and "snapshot" in writes and writes.index(device) < writes.index("snapshot"), writes
    assert pg.evaluate("async () => (await window.troveNet.backend.owner.listPublished()).map(f => f.kind)") == ["snapshot"]
    assert all(k != "ops" for k in pg.evaluate("async () => (await window.troveNet.backend.owner.listPrivate()).map(f => f.kind)"))

    print("a click on the count while the login has lapsed logs in again first")
    reopen(run.base + "/?backend=fake&idle=500")
    expect(run.card(archive)).to_be_visible(timeout=10000)
    pg.evaluate("() => window.troveNet.backend.owner.expire()")
    run.card(archive).locator('[data-act="up"]').click()
    expect(pg.locator("#connect-btn")).to_be_visible(timeout=10000)
    expect(count).to_have_text("1 unsent")
    count.click()
    expect(pg.locator("#connect-btn")).to_be_hidden(timeout=10000)
    expect(count).to_be_hidden()
    expect(pg.locator("#notice")).to_be_hidden()

    print("logged out after a login: the own folder shows read-only, without via you")
    assert pg.evaluate("() => localStorage.getItem('trove-net-fake:trove-net-own')").startswith("#follow=")
    signed_in = """s => {
      const k = 'trove-net-fake:trove-net-fake';
      const d = JSON.parse(localStorage.getItem(k));
      d.owner.signedIn = s;
      localStorage.setItem(k, JSON.stringify(d));
    }"""
    pg.evaluate(signed_in, False)
    pg.goto(run.base + "/?backend=fake")
    expect(pg.locator("#connect-btn")).to_have_text("login")
    expect(run.card(run.base + "/_help.html")).to_be_visible(timeout=20000)
    expect(run.card(run.base + "/_help.html")).not_to_contain_text("via you")
    expect(pg.locator("#account")).to_be_hidden()
    run.shot("19-logged-out-own")
    pg.select_option("#owner-select", "mine")
    expect(run.card(run.base + "/_help.html")).to_be_visible()
    expect(run.card(nethack)).to_have_count(0)
    pg.select_option("#owner-select", "all")
    pg.evaluate(signed_in, True)
    reopen(run.base + "/?backend=fake")

    print("sign out: back to read-only, nothing of the account left on the page")
    pg.click('h1 a[data-nav=""]')
    expect(run.card(nethack)).to_be_visible(timeout=10000)
    other = run.ctx.new_page()
    other.goto(pg.url)
    expect(other.locator("#account")).to_be_visible(timeout=10000)
    pg.click("#signout-btn")
    for tab in (pg, other):
        expect(tab.locator("#connect-btn")).to_be_visible(timeout=10000)
        expect(tab.locator("#account")).to_be_hidden()
        expect(tab.locator("#links .link")).to_have_count(0)
    assert pg.evaluate("() => JSON.parse(localStorage.getItem('trove-net-fake:trove-net-follow-tags') || '[]').length === 0")


def check_vocab(root):
    print("TAGS.md vocabulary file")
    with gzip.open(os.path.join(root, "vocab", "trove.jsonl.gz"), "rt") as f:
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
