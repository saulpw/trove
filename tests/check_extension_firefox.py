#!/usr/bin/env python3
"""Headless Firefox check of the extension, offline.

Installs the build as a temporary add-on over the remote debugging protocol
(Playwright's Firefox cannot load extensions or open moz-extension pages),
then drives the background page through its console: site.js runs on the
site, content.js shows the panel, Enter in the panel reaches the background,
a failed add sets the toolbar badge, and the add window (for pages that
refuse scripts) loads.

usage: check_extension_firefox.py EXTENSION_DIR
"""

import json
import os
import socket
import sys
import tempfile
import time

from playwright.sync_api import sync_playwright

ADDON_ID = "trove@goodlinks.pw"
PORT = 6123
PAGE = "<!DOCTYPE html><title>test page</title><h1>test page</h1><a id=get-extension>x</a>"


class RDP:
    def __init__(self, port):
        for _ in range(100):
            try:
                self.s = socket.create_connection(("127.0.0.1", port))
                break
            except ConnectionRefusedError:
                time.sleep(0.1)
        self.buf = b""
        self.recv()

    def recv(self):
        while True:
            if b":" in self.buf:
                n, rest = self.buf.split(b":", 1)
                if len(rest) >= int(n):
                    msg, self.buf = rest[:int(n)], rest[int(n):]
                    return json.loads(msg)
            self.buf += self.s.recv(65536)

    def send(self, m):
        b = json.dumps(m).encode()
        self.s.sendall(str(len(b)).encode() + b":" + b)

    def req(self, m):
        self.send(m)
        while True:
            r = self.recv()
            if r.get("from") == m["to"]:
                return r


class Background:
    """The add-on's background page console: run() awaits a JS expression's promise."""

    def __init__(self, rdp, addon_id):
        self.rdp = rdp
        addons = rdp.req({"to": "root", "type": "listAddons"})["addons"]
        actor = next(a["actor"] for a in addons if a.get("id") == addon_id)
        watcher = rdp.req({"to": actor, "type": "getWatcher"})["actor"]
        rdp.send({"to": watcher, "type": "watchTargets", "targetType": "frame"})
        self.console = None
        while not self.console:
            m = rdp.recv()
            t = m.get("target", {})
            if m.get("type") == "target-available-form" and "_generated_background_page" in t.get("url", ""):
                self.console = t["consoleActor"]

    def _eval(self, js):
        rid = self.rdp.req({"to": self.console, "type": "evaluateJSAsync", "text": js})["resultID"]
        while True:
            m = self.rdp.recv()
            if m.get("type") == "evaluationResult" and m.get("resultID") == rid:
                if m.get("exceptionMessage"):
                    raise RuntimeError(m["exceptionMessage"])
                return m.get("result")

    def run(self, js, timeout=10):
        self._eval(f"globalThis.__out = undefined; Promise.resolve({js}).then("
                   "v => globalThis.__out = JSON.stringify({v}), e => globalThis.__out = JSON.stringify({e: String(e)}))")
        end = time.time() + timeout
        while time.time() < end:
            out = self._eval("globalThis.__out")
            if isinstance(out, str):
                r = json.loads(out)
                if "e" in r:
                    raise RuntimeError(r["e"])
                return r.get("v")
            time.sleep(0.1)
        raise TimeoutError(js)


def main():
    ext = os.path.abspath(sys.argv[1])
    with sync_playwright() as p, tempfile.TemporaryDirectory() as profile:
        ctx = p.firefox.launch_persistent_context(
            profile, headless=True, args=["-start-debugger-server", str(PORT)],
            firefox_user_prefs={
                "devtools.debugger.remote-enabled": True, "devtools.debugger.prompt-connection": False,
                "devtools.chrome.enabled": True,
                # offline: the background's fetches fail fast, the page is served by route()
                "network.proxy.type": 1, "network.proxy.http": "127.0.0.1", "network.proxy.http_port": 9,
                "network.proxy.ssl": "127.0.0.1", "network.proxy.ssl_port": 9,
            })
        rdp = RDP(PORT)
        root = rdp.req({"to": "root", "type": "getRoot"})
        installed = rdp.req({"to": root["addonsActor"], "type": "installTemporaryAddon", "addonPath": ext})
        assert installed.get("addon", {}).get("id") == ADDON_ID, installed
        bg = Background(rdp, ADDON_ID)

        page = ctx.pages[0] if ctx.pages else ctx.new_page()
        errors = []
        page.on("console", lambda m: errors.append(m.text) if m.type == "error" else None)
        page.on("pageerror", lambda e: errors.append(str(e)))
        ctx.route("https://goodlinks.pw/**", lambda r: r.fulfill(status=200, content_type="text/html", body=PAGE))
        page.goto("https://goodlinks.pw/x")
        page.wait_for_function("!document.getElementById('get-extension')", timeout=5000)

        tab = "browser.tabs.query({url: 'https://goodlinks.pw/*'}).then(t => t[0].id)"
        bg.run(f"{tab}.then(id => browser.scripting.executeScript({{target: {{tabId: id}}, files: ['content.js']}}))")
        page.wait_for_selector("#trove-bookmarklet-widget", state="attached", timeout=5000)
        page.keyboard.type("testtag")
        page.keyboard.press("Enter")
        end = time.time() + 10
        while bg.run("browser.action.getBadgeText({})") != "!":
            assert time.time() < end, "no ! badge after a failed add"
            time.sleep(0.2)
        log = bg.run("browser.storage.local.get('log').then(x => x.log)")
        assert log[0]["kind"] == "add" and not log[0]["ok"] and log[0]["detail"].startswith("https://goodlinks.pw/x"), log[0]
        assert "add failed" in bg.run("browser.action.getTitle({})")

        bg.run("browser.windows.create({url: browser.runtime.getURL('add.html?url=https://example.com/&title=Example'), type: 'popup', width: 380, height: 480})")
        time.sleep(1)
        titles = bg.run("browser.tabs.query({}).then(t => t.map(x => x.title))")
        assert "add Example" in titles, titles
        ctx.close()
    assert not errors, errors
    print("PASS")


if __name__ == "__main__":
    main()
