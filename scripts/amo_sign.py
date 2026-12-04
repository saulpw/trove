#!/usr/bin/env python3
"""Sign a Firefox add-on as unlisted on addons.mozilla.org and download the .xpi.

Credentials (AMO_JWT_ISSUER, AMO_JWT_SECRET) are read from an env-style file and
never printed.

usage: amo_sign.py ENV_FILE ADDON_DIR OUT_XPI
"""

import base64
import hashlib
import hmac
import io
import json
import os
import sys
import time
import uuid
import zipfile

import requests

API = "https://addons.mozilla.org/api/v5"


def read_env(path):
    env = {}
    for line in open(path):
        line = line.strip()
        if line and not line.startswith("#") and "=" in line:
            k, v = line.split("=", 1)
            env[k.strip()] = v.strip().strip('"').strip("'")
    return env


def b64(data):
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode()


def auth(issuer, secret):
    now = int(time.time())
    head = b64(json.dumps({"alg": "HS256", "typ": "JWT"}).encode())
    body = b64(json.dumps({"iss": issuer, "jti": str(uuid.uuid4()), "iat": now, "exp": now + 60}).encode())
    sig = b64(hmac.new(secret.encode(), f"{head}.{body}".encode(), hashlib.sha256).digest())
    return {"Authorization": f"JWT {head}.{body}.{sig}"}


def zip_dir(d):
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as z:
        for root, _, files in os.walk(d):
            for f in sorted(files):
                p = os.path.join(root, f)
                z.write(p, os.path.relpath(p, d))
    return buf.getvalue()


def poll(fn, what, tries=60, wait=5):
    for _ in range(tries):
        r = fn()
        if r is not None:
            return r
        time.sleep(wait)
    sys.exit(f"timed out waiting for {what}")


def main():
    env_file, addon, out = sys.argv[1:4]
    env = read_env(env_file)
    h = lambda: auth(env["AMO_JWT_ISSUER"], env["AMO_JWT_SECRET"])
    manifest = json.load(open(os.path.join(addon, "manifest.json")))
    guid = manifest["browser_specific_settings"]["gecko"]["id"]
    version = manifest["version"]

    r = requests.post(f"{API}/addons/upload/", headers=h(),
                      files={"upload": ("addon.zip", zip_dir(addon))}, data={"channel": "unlisted"})
    if not r.ok:
        sys.exit(f"upload HTTP {r.status_code}: {r.text[:1000]}")
    up = r.json()["uuid"]
    print(f"uploaded {guid} {version}; validating")

    def validated():
        u = requests.get(f"{API}/addons/upload/{up}/", headers=h()).json()
        return u if u.get("processed") else None
    u = poll(validated, "validation")
    if not u.get("valid"):
        print(json.dumps(u.get("validation", u), indent=1)[:4000])
        sys.exit("validation failed")
    print("valid; creating version")

    r = requests.put(f"{API}/addons/addon/{guid}/", headers=h(), json={"version": {"upload": up}})
    if r.status_code == 400 and "already" in r.text.lower() or r.status_code == 409:
        r = requests.post(f"{API}/addons/addon/{guid}/versions/", headers=h(), json={"upload": up})
    if not r.ok:
        sys.exit(f"version create HTTP {r.status_code}: {r.text[:1000]}")
    body = r.json()
    vid = body.get("latest_unlisted_version", body).get("id") if "latest_unlisted_version" in body else body["id"]

    def signed():
        v = requests.get(f"{API}/addons/addon/{guid}/versions/{vid}/", headers=h()).json()
        f = v.get("file") or {}
        return f if f.get("status") == "public" and f.get("url") else None
    f = poll(signed, "signing")
    xpi = requests.get(f["url"], headers=h())
    xpi.raise_for_status()
    with open(out, "wb") as o:
        o.write(xpi.content)
    print(f"signed: {out} ({len(xpi.content)} bytes)")


if __name__ == "__main__":
    main()
