BUILDDIR := _build

.PHONY: setup setup-worktrees serve add build typecheck test test-js test-csp test-net-ui test-real-drive test-real-nextcloud dedup compact compact-fast extract-inbox import process-issues process-local fill-titles add-user remove-user list-users web-extract web-import pull-links push-links deploy-links tags create-build-hook normalize-tags autotag rewrite-amazon probe-fixture probe-run trove-index vocab drive-links extension test-extension extension-release extension-firefox-sign extension-chrome-zip extension-art

COUNT ?= 1

all: build

# Install dependencies
setup: setup-worktrees
	npm install
	npm install -g netlify-cli
	pip3 install pytest yt-dlp

# Create persistent worktrees for orphan branches
setup-worktrees:
	@test -d .links || git worktree add .links links
	@test -d .meta || git worktree add .meta meta

# Start a local server to view the site
serve:
	netlify dev

# Add a link: make add URL="https://example.com" TITLE="Example" TAGS="tag1 tag2" NOTES="note"
add:
	python3 scripts/add_link.py ${URL} ${TAGS} $(if ${TITLE},-t "${TITLE}") $(if ${NOTES},-n "${NOTES}")

# Ensure .links worktree exists and is up to date
pull-links:
	@test -d .links || git worktree add .links links
	@cd .links && git pull --ff-only origin links 2>/dev/null || true

# Commit changes in .links worktree
push-links:
	@cd .links && git add -A && \
	if git diff --cached --quiet; then \
		echo "No changes to commit"; \
	else \
		git commit -m "${MSG}" && echo "Committed to links branch: ${MSG}"; \
	fi

deploy-links:
	@cd .links && git pull --rebase origin links && git push origin links
	@SITE_ID=$$(netlify api listSites --data '{"filter":"all"}' | jq -r '.[] | select(.ssl_url == "https://trove.saul.pw") | .id') && \
	test -n "$$SITE_ID" && \
	netlify api createSiteBuild --data "{\"site_id\": \"$$SITE_ID\"}" | jq -r '"Netlify build started: deploy " + .deploy_id'

tags: pull-links
	mkdir -p ${BUILDDIR}
	python3 scripts/generate_tags.py > ${BUILDDIR}/tags.jsonl

VOCAB_SRC ?= TAGS.md
VOCAB_OUT ?= ${BUILDDIR}/vocab/trove.jsonl.gz
DRIVE_FOLLOW ?= .meta/secrets/drive-follow-link

drive-links: pull-links
	npx esbuild scripts/drive_links.ts --bundle --platform=node --format=cjs --log-level=warning | node - ${DRIVE_FOLLOW} .meta/secrets/google-api-key .links/trove-log.jsonl ${DRIVE_STATE}
	${MAKE} push-links MSG="Links from Drive"

vocab:
	npx esbuild scripts/build_vocab.ts --bundle --platform=node --format=cjs --log-level=warning | node - ${VOCAB_SRC} ${VOCAB_OUT} $$(git log -1 --format=%ct000 -- ${VOCAB_SRC} 2>/dev/null)

# Build for Netlify deployment
build: pull-links tags vocab
	mkdir -p ${BUILDDIR}
	npx esbuild src/bookmarklet.ts --bundle --minify --outfile=${BUILDDIR}/bookmarklet-code.txt
	npx esbuild src/bookmarklet.ts --bundle --outfile=${BUILDDIR}/bookmarklet.js
	npx esbuild src/net/app.ts --bundle --loader:.txt=text --outfile=${BUILDDIR}/app.js
	npx esbuild src/net/submit.ts --bundle --outfile=${BUILDDIR}/submit.js
	npx esbuild src/sitename-page.ts --bundle --outfile=${BUILDDIR}/sitename.js
	npx esbuild src/net/import.ts --bundle --outfile=${BUILDDIR}/import.js
	cp src/_help.html src/_submit.html src/_privacy.html src/_nextcloud.html src/_import.html src/_site.jsonl src/llms.txt src/style.css src/net/net.css ${BUILDDIR}/
	cp -r src/img ${BUILDDIR}/
	sed 's/BUILD_TIMESTAMP/$(shell date +%s)/' src/index.html > ${BUILDDIR}/index.html
	python3 scripts/dedup_trove.py .links/trove-log.jsonl ${BUILDDIR}/trove.jsonl
	mkdir -p ${BUILDDIR}/ext && if [ -d extension/release ]; then cp -r extension/release/. ${BUILDDIR}/ext/; fi

# Browser extension, unpacked: _build/extension-chrome and _build/extension-firefox
extension:
	for b in chrome firefox; do \
		d=${BUILDDIR}/extension-$$b; mkdir -p $$d && \
		npx esbuild extension/background.ts extension/content.ts extension/add.ts extension/site.ts extension/options.ts --bundle --outdir=$$d --log-level=warning && \
		cp extension/options.html extension/add.html extension/options.css extension/icon-*.png $$d/ && \
		python3 scripts/extension_manifest.py $$b extension/manifest.json $$d/manifest.json || exit 1; \
	done

# Sign the Firefox build on AMO (unlisted) into extension/release/, and zip the Chrome Web Store build
AMO_ENV ?= ${HOME}/git/trove/.meta/secrets/extension-stores-env
EXT_VERSION = $(shell python3 -c 'import json; print(json.load(open("extension/manifest.json"))["version"])')
extension-release: extension-firefox-sign extension-chrome-zip

extension-firefox-sign: extension
	python3 scripts/amo_sign.py ${AMO_ENV} ${BUILDDIR}/extension-firefox extension/release/trove-${EXT_VERSION}.xpi
	python3 scripts/extension_updates.py extension/release

extension-chrome-zip: extension
	rm -f ${BUILDDIR}/trove-chrome-${EXT_VERSION}.zip
	python3 scripts/extension_manifest.py chrome-store extension/manifest.json ${BUILDDIR}/extension-chrome/manifest.json
	cd ${BUILDDIR}/extension-chrome && zip -qr ../trove-chrome-${EXT_VERSION}.zip .
	python3 scripts/extension_manifest.py chrome extension/manifest.json ${BUILDDIR}/extension-chrome/manifest.json

# Icons from extension/icon.svg, and the Web Store screenshot into .meta/tmp
extension-art: build
	${PLAYWRIGHT_PY} scripts/extension_art.py ${BUILDDIR} ${HOME}/git/trove/.meta/tmp/trove-store-screenshot.png

test-extension: extension
	${PLAYWRIGHT_PY} tests/check_extension.py ${BUILDDIR}/extension-chrome
	${PLAYWRIGHT_PY} tests/check_extension_firefox.py ${BUILDDIR}/extension-firefox

# Write the dtrove Drive probe fixture: make probe-fixture PROBE_FIXTURE=~/git/trove/.meta/tmp/dtrove-probe-fixture
PROBE_FIXTURE ?= ${BUILDDIR}/probe-fixture
probe-fixture:
	python3 scripts/gen_probe_fixture.py ${PROBE_FIXTURE}

# Run the dtrove Drive probe unattended in headless Chromium: make probe-run FOLDER=<drive folder id>
probe-run: build
	@test -n "${FOLDER}" || { echo "usage: make probe-run FOLDER=<drive folder id>"; exit 1; }
	npx esbuild src/net/probe.ts --bundle --outfile=${BUILDDIR}/probe.js
	cp src/net/probe.html ${BUILDDIR}/
	${PLAYWRIGHT_PY} scripts/probe_run.py ${FOLDER}

# Index a folder of published files for a static host: make trove-index DIR=<dir>
trove-index:
	@test -n "${DIR}" || { echo "usage: make trove-index DIR=<folder of ops-*.jsonl.gz>"; exit 1; }
	scripts/trove_index.py ${DIR}

# Local Nextcloud for the Nextcloud tests (idempotent; Apache on :8080, data in ~/.cache/nextcloud)
nextcloud-local:
	scripts/nextcloud_local.sh

# Nextcloud CORS spike against the local Nextcloud (scripts/nextcloud_local.sh)
nextcloud-spike:
	${PLAYWRIGHT_PY} scripts/nextcloud_spike.py

# Type check TypeScript (no output)
typecheck:
	npx tsc --noEmit


# Syntax check all Python files, then run tests
test: test-js
	python3 -m py_compile scripts/*.py && echo "Syntax OK"
	python3 -m pytest tests/ -v

test-js:
	@mkdir -p ${BUILDDIR}
	@test -f ${BUILDDIR}/bookmarklet-code.txt || npx esbuild src/bookmarklet.ts --bundle --minify --outfile=${BUILDDIR}/bookmarklet-code.txt
	npx esbuild tests/js/*.test.ts --bundle --platform=node --format=cjs --loader:.txt=text --outdir=${BUILDDIR}/tests
	node --test --test-reporter=spec ${BUILDDIR}/tests/*.test.js

# Headless check: bookmarklet submit popup escapes archive.org wombat.js (needs network)
PLAYWRIGHT_PY ?= ${HOME}/.venvs/claude/bin/python
test-csp:
	${PLAYWRIGHT_PY} tests/check_bookmarklet_csp.py

test-net-ui: build
	${PLAYWRIGHT_PY} tests/check_net_ui.py ${BUILDDIR} ${SHOTS}
	${PLAYWRIGHT_PY} tests/check_pinned.py ${BUILDDIR}

test-real-drive: build
	npx esbuild tests/real/realdrive.ts --bundle --outfile=${BUILDDIR}/realdrive.js
	cp tests/real/realdrive.html ${BUILDDIR}/
	${PLAYWRIGHT_PY} tests/check_real_drive.py ${BUILDDIR}

# Opt-in: the real Nextcloud code against the local Nextcloud (scripts/nextcloud_local.sh)
test-real-nextcloud: build
	pgrep -x apache2 >/dev/null || ${MAKE} nextcloud-local
	npx esbuild tests/real/realnc.ts --bundle --outfile=${BUILDDIR}/realnc.js
	cp tests/real/realnc.html ${BUILDDIR}/
	${PLAYWRIGHT_PY} tests/check_real_nextcloud.py ${BUILDDIR}

# Deduplicate trove-log.jsonl (standalone)
dedup:
	python3 scripts/dedup_trove.py .links/trove-log.jsonl .links/trove-log.jsonl

# Import links from markdown files
import:
	python3 scripts/import_md_links.py ~/git/saul.pw/posts/links

# Process GitHub issue submissions and add to trove-log.jsonl
process-issues:
	python3 scripts/process_issues.py

# Process local JSON issue files (offline, for testing)
process-local:
	python3 scripts/process_local_issues.py --issues-dir ${ISSUES_DIR} --output ${OUTPUT}

# Fill in missing titles for existing links
fill-titles:
	python3 scripts/process_issues.py --fill-titles

# User management: manage TROVE_USERS env var on Netlify
add-user:
	@python3 scripts/manage_users.py add "${NAME}"

remove-user:
	@python3 scripts/manage_users.py remove "${NAME}"

list-users:
	python3 scripts/manage_users.py list

# Extract links from a webpage into a reviewable PSV file
import-url:
	python3 scripts/import_web_links.py extract ${URL} ${TAGS}

# Import links from a reviewed PSV file into trove-log.jsonl
import-psv:
	python3 scripts/import_web_links.py import ${PSV}

# Create a Netlify build hook and save it as a GitHub Actions secret
create-build-hook:
	@SITE_ID=$$(netlify status --json | jq -r '.siteData.id') && \
	HOOK_URL=$$(netlify api createSiteBuildHook --data "{\"site_id\": \"$$SITE_ID\", \"body\": {\"title\": \"links-updated\", \"branch\": \"main\"}}" | jq -r '.url') && \
	gh secret set NETLIFY_BUILD_HOOK --body "$$HOOK_URL" && \
	echo "Build hook created and saved as GitHub secret"

# Normalize tags according to TAGS.md conventions
normalize-tags:
	python3 scripts/normalize_tags.py

# Auto-tag untagged links using AI
autotag: build
	python3 scripts/autotag.py --count ${COUNT}

# Rewrite Amazon book URLs to OpenLibrary (dry run; use APPLY=--apply to write)
rewrite-amazon:
	python3 scripts/rewrite_amazon.py ${APPLY}

# Compact trove-log: strip tracking params, dedup, health-check dead links
compact:
	python3 scripts/compact_trove.py

# Compact without health checks or commit (fast, local-only)
compact-fast:
	python3 scripts/compact_trove.py --no-health-check --no-commit

clean:
	rm -rf ${BUILDDIR}/*

extract-inbox:
	python3 .meta/inbox/extract_dumps.py
