# Link Tagger - Dev Guide

A simple static website to share lists of links at a public mnemonic url.  e.g. trove.saul.pw/games is a list of games

## Project Structure
- `src/` - Frontend source files (HTML, CSS, TypeScript)
  - `index.html` - Static frontend HTML structure
  - `help.html` - Help page
  - `submit.html` - Submit page
  - `privacy.html` - Privacy policy page
  - `style.css` - Frontend CSS styles
  - `frontend.ts` - Frontend orchestration: page state, routing, ratings, card editing, wiring a `LinkSource` to the UI
  - `links.ts` - `Link` type (with optional provenance `via`/`sources`/`score`), `LinkSource`, `jsonlSource()`, `parseLinksJsonl()`, `parseTags()`, `normalizeUrl()`
  - `filter.ts` - Pure filtering and sorting: `tagFiltersFromPath()`, `matchesTagFilters()`, `filterLinksByTime()`, `searchLinks()`, `splitByRating()`, `sortLinks()`
  - `render.ts` - Card HTML from data: `renderCards(links, ratings, signedIn)`, `renderThumbnail()`, `esc()`, `formatDate()`, `formatDuration()`, `isThumbnailUrl()`
  - `auth.ts` - Auth primitives (credentials, sign-in UI, password visibility)
  - `tags.ts` - Tag sidebar, tag menus, and tag editing operations.  The hosting page supplies state and actions through `setTagHost()` (`frontend.ts` and `net/app.ts` each register one), so `tags.ts` never imports a page module.
  - `addlink.ts` - Shared link submission logic (used by bookmarklet)
  - `bookmarklet.ts` - Bookmarklet widget TypeScript (IIFE injected on external pages)
  - `autocomplete.ts` - Shared tag autocomplete logic (used by bookmarklet)
  - `text.d.ts` - TypeScript declaration for .txt imports (esbuild text loader)
  - `net/probe.html`, `net/probe.ts` - Throwaway dtrove Drive download probe (phase 0), built to `_build/net/` only by `make probe-run`.  `data-probe` on `<html>` (`running`/`done`/`error`) and `window.probeResults()` are the automation hooks.
  - `net/backend/` - dtrove storage backends (phase 3).  `types.ts` (`Backend` = `Reader` + optional `Owner`, `FileMeta`, `BackendError` codes), `drive.ts` (Drive by API key for readers, every download checked against the listing's sha256; Drive lists a trashed or deleted folder as empty, so an empty listing checks the folder's own metadata and reports `notfound`; a download with no response is a block only if a metadata call by key still answers; owner writes by token), `google.ts` (GIS token client, `fetchAppConfig()` from `/.netlify/functions/config`), `rate.ts` (`RATE` download budget from the phase 0 probe: 100 per rolling 15 min, 50 in the window after a block, 30 min backoff then one probe read per 10 min; `KeyBudget` keeps it in localStorage under `BUDGET_KEY` so tabs share it, and `app.ts` calls `SyncEngine.resume()` on its storage event), `plainurl.ts` (trove.jsonl -> link records, also the one-time import; an ops file, gzipped or not, passes through), `fake.ts` (in-memory backend; `demoBackend(kv)` seeds four demo sources (one encrypted with `DEMO_KEY`) and an alias vocabulary, and persists to localStorage so the add popup and reloads share it), `cache.ts` (IndexedDB file/source cache behind an injectable `Store`), `index.ts` (`createBackend()`)
  - `net/sync.ts` - dtrove sync engine (phase 4).  `SyncEngine` folds the cache on `start()`, then lists followed sources on an adaptive schedule (`POLICY.pollTiers`), downloads unseen files under a concurrency cap (most recently changed source first), defers on `blocked`/`throttled` (the block notice stays until a download lands, which releases every blocked job), and emits `fold`/`status` events to `subscribe()` listeners.  Injectable `Clock`.  `use(list)` attaches a `FollowList` (an `OwnTrove`, or `LocalFollows` while signed out): the engine follows exactly what it holds and folds its `records()` as author `SELF`.  A 404 on a listed file relists; dropped files are pruned only once the new listing is fully downloaded.  A source is vanished after two 404 listings at least `POLICY.vanishAfterMs` (an hour) apart, with no listing success between; the first 404 retries within the hour.  Vanished sources leave the live fold but stay in `dump()`; a seed carries the archive's vanished flag.
  - `net/index.html`, `net/app.ts`, `net/net.css` - The networked app at `/net/` (phase 6; Netlify `/net/*` fallback).  CSP is a Netlify header on `/net/*` in `netlify.toml` (no meta tag); no inline script or handlers (`data-act` + delegation).  Links view reuses `filter.ts`/`tags.ts`; follows page at `/net/_follows`; share panel (follow link, encryption toggle -> `rotate()`); Connect Drive, read-only while signed out; sign out flushes, calls `Backend.signOut()`, clears the account's localStorage keys (`forgetAccount()` in `session.ts`) and deletes the IndexedDB cache and op queue (a failed flush asks before discarding unsent ops), then reloads.  `?backend=fake` runs on the persisted demo (`window.troveNet` exposes backend/engine/own for tests); "reset demo" in the footer clears it.
  - `net/privacy.html`, `net/terms.html` - The networked app's privacy policy and terms (`/net/privacy`, `/net/terms`), needed for Google brand verification; drafts pending Saul's review.
  - `net/add.html`, `net/add.ts`, `net/bookmarklet.ts` - `/net/add?url=&title=&notes=` popup that opens the own trove append-only (`openToAppend`), writes a link op, flushes, tells other tabs over `BroadcastChannel('trove-net')`, and closes; the networked bookmarklet only opens it (`__TROVE_ADD__` set by `app.ts`).  The trove.saul.pw bookmarklet is separate and unchanged.
  - `net/model.ts`, `net/cards.ts`, `net/session.ts` - DOM-free app logic (fold -> `NetLink`s with via/score/per-tag scores, vote targets and toggling, save fields, `trove_ratings` import, progress, add params), CSP-safe card HTML, and the remembered Google user / storage helpers shared by both pages (`storage(search)` prefixes every key under `?backend=fake`, so the demo never touches real state).  A save's `via` is `publicVia()`: `drive`, or a plain URL's origin, never a folder ID (a read key).  Display title/desc/thumb come from `core/score.ts` `view()` by trust: own records, then holders' link/save records (earliest holder first), then own or holders' `meta`, then vote titles (others' only when nobody holds the URL); a non-holder's `meta` never shows.  Own votes and saves copy only `NetLink.copyTitle`, set when the title came from the owner or a holder.
  - `net/archive.ts`, `net/archive-view.ts`, `net/archive-ui.ts` - Community archive (phase 8).  `Archive.backup(engine, followed)` merges `SyncEngine.dump()` with every archive in `appDataFolder` (union; records a source no longer publishes go to `past`; archived sources this device doesn't hold are carried forward, and ones the owner unfollowed are kept with `unfollowed: true` while `KEEP_UNFOLLOWED` is set, an undecided policy) and writes chunks `archive-<device>-<time>-<n>.jsonl.gz` (source header line, records, optional `past` marker and records; headers repeat when a source spans chunks), then the sha256-guarded index `archive.jsonl.gz`.  `Archive.restore(engine, follows)` seeds sources with nothing downloaded via `SyncEngine.seed()`: the seed is a cached `seed:<source>` file plus `SourceState.seed` (covered file IDs, never downloaded), dropped once no covered file is listed.  `archive-view.ts` folds everything ever seen and marks links the live fold lacks (`NetLink.gone`: deleted, vanished, dropped); `archive-ui.ts` holds the Live/Archive toggle, the weekly check, and the last-backup line, so `app.ts` only calls into it.
  - `net/follows.ts` - `Follows` (a follow list the UI changes, plus per-source nicknames; `OwnTrove` fits it) and `LocalFollows` (signed-out follows and nicknames in localStorage; on connect `handOver()` detaches the engine, then `moveInto(own)`, so the emptied local list never drops cached files).  A `FollowTarget` with `vocab: true` (`&vocab=1` in a follow link) is a vocabulary: its aliases apply after the owner's own.
  - `net/alias-model.ts`, `net/alias-panel.ts` - Tag aliases UI (phase 7): DOM-free groups (what a tag does now, candidate targets with evidence from `suggestAliases`) and the aliases panel, opened by the nav button or "treat as..." in a tag menu (`TagHost.menuExtras`).  `model.ts` `expandFor()` feeds `aliasResolver` (own, then vocabularies, then raw) into `netLinks()`.
  - `net/core/records.ts` - Record types and validation.  `LIMITS` bounds every decode: bytes (compressed and raw), lines/records per file and per source, files and bytes per listing, line length, and parse time; `scanJsonl()` is the one JSONL reader (time-sliced: yields every `sliceMs`, refuses past `parseMs`) that ops files, private files, archive chunks, and trove.jsonl all go through.  `readCapped()` in `backend/types.ts` stops a response body at its cap while streaming.
  - `net/core/tagsmd.ts` - TAGS.md's `## Aliases` table -> alias records with content-hash op IDs; `scripts/build_vocab.ts` (`make vocab`, run by `make build`) writes `_build/net/vocab/trove.jsonl.gz`; bad rows warn and are skipped, never failing the build.
  - `net/own.ts` - dtrove own trove (phase 5): `OwnTrove.open()` connects and recovers own records, follows, nicknames (`name` records keyed by source ID), and settings from Drive; write API (link/save/vote/alias/delete/meta) batches ops into `ops-<device>-<time>.jsonl.gz`, written `IDLE_MS` (5 min) after the last change (every change restarts the wait; no write on tab hide), plus `beacon()` on `pagehide` (fetch keepalive of bytes `prepare()` encoded ahead, via optional `Owner.keepalive`); every op goes to the `OpQueue` (`net/queue.ts`, IndexedDB `trove-net-queue`, keyed by op ID with `who` = email + device) as it is made and leaves only once a Drive file holds it; `open()`/`openToAppend()` restore what a closed tab left (dropping what Drive already holds) and write it on the idle rule from its last change; `flush()` runs under `navigator.locks` and first drops ops another tab already sent (gone from the queue); `refresh()` (open, and the app's 10-minute check) compacts a space holding an ops file modified before local midnight or past `COMPACT_AT` (50 op files or 512 KiB), never `flush()`, so the add popup never compacts; `compact()` forces it (the app's pending-count button, after a flush); `onPending` reports `pending()` changes; follows and settings are private ops in `appDataFolder`; compaction writes a snapshot then trashes what it covers; `rotate()` is the encryption toggle (load what other devices wrote, republish to `Owner.newPublished()`, pin it in the private `published` setting; the old folder is trashed by whichever device re-reads the pin once it is `RETIRE_AFTER_MS` (30 min) old).  Other devices follow the pin on `refresh()` (the app calls it when the tab becomes visible and every 10 minutes) or before a flush at most every 10 minutes, and queue whatever the new folder lacks, so ops written late to the old folder carry over.  `OwnTrove.openToAppend()` (the add popup) reads only private state, so an append downloads nothing published.  Own files are read by token (`Owner.readPublished`), outside the per-IP download block.  Device ID in localStorage behind an injectable `KV`.  `subscribe()` reports own record and follow changes.
- `scripts/` - Python CLI tools and utilities
  - `trove_utils.py` - Shared utilities. `load_trove()`, `save_trove()`, `create_link_entry()`
  - `add_link.py` - CLI to add links to trove-log.jsonl (auto-fetches title, triggers archive.org, commits)
  - `process_issues.py` - Processes GitHub issue submissions into trove-log.jsonl
  - `process_local_issues.py` - Offline issue processing from local JSON files (for testing)
  - `import_md_links.py` - One-time bulk import from markdown files
  - `import_web_links.py` - Extract/import links from web pages
  - `manage_users.py` - CLI to manage production Netlify `TROVE_USERS`; hidden password prompt, strict reads, verified writes. Netlify can return exit 0 without a linked project, so require JSON and validate linkage. Clear the last user through the dashboard (CLI empty writes can retain the old value).
  - `compact_trove.py` - Compactor: strips tracking params, deduplicates log, health-checks links, adds archive.org fallback URLs
  - `dedup_trove.py` - Deduplicate trove-log.jsonl
  - `generate_tags.py` - Build tags.jsonl from trove-log.jsonl
  - `normalize_tags.py` - Normalize tags according to TAGS.md conventions
  - `autotag.py` - Auto-tag untagged links using AI
  - `gen_probe_fixture.py` - Writes the dtrove probe fixture (300 ~20 KB JSONL/gzip/binary files + `manifest.json`); `make probe-fixture PROBE_FIXTURE=<dir>`
  - `build_vocab.ts` - TypeScript (bundled by esbuild, piped to node): TAGS.md Aliases table -> gzipped alias ops; `make vocab`
  - `probe_run.py` - Unattended probe run: serves `_build` on localhost:8888, drives headless Chromium, reads the key from `.meta/secrets/dtrove-drive-key`, saves `.meta/spikes/dtrove-probe-results-<date>.json`; `make probe-run FOLDER=<id>`
- `tests/` - Python tests and test fixtures
  - `test_compact_trove.py` - Tests for compact_trove.py (strip, merge, health check, archive)
  - `test_dedup_trove.py` - Tests for dedup_trove.py
  - `test_process_issues.py` - Tests for process_issues.py
  - `test_issues/` - Test fixture data
  - `check_net_ui.py` - Headless Chromium check of `/net/` on the fake backend (serves `_build` with `netlify.toml`'s headers and 200 rewrites parsed from the file, checks the `/net/*` CSP header; follow, connect, vote, save, share/rotate, block notice, bookmarklet popup, unfollow, nicknames, vocabulary follow, unsent changes across a reload (queue restore with `keepaliveOff`, and keepalive), a lapsed token on `&idle=500` (fake only: shortens the idle wait), treat-as and suggested aliases, the built vocab file, archive backup and view toggle; fails on CSP violations); `make test-net-ui SHOTS=<dir>` also saves screenshots
  - `check_real_drive.py`, `real/realdrive.{ts,html}` - `make test-real-drive` (opt-in, needs network and grayroom's test-account secrets): the real `OwnTrove`/`SyncEngine`/`DriveBackend`/`Archive` against real Drive at `http://localhost:8888/net/realdrive.html` (built only by that target).  The test bundle's `google` global replaces only the GIS popup, handing `GisTokens` tokens minted in Python (`expose_function('mintToken')`).  Without `drive.appdata` it passes `DriveDeps.privateFolder` (a plain `trove/<name>` folder for private files).  Deletes every `trove` tree it made on both accounts; `scrub()` keeps keys and tokens out of output.
  - `js/` - Frontend TypeScript tests (`node --test`, bundled by esbuild). `domstub.ts` stubs `localStorage`/`document`/`window.location` so `src/frontend.ts` module init runs headless; import it first in every test file.  `backend-fakedrive.ts` is a fake Drive v3 `fetch` (ported from grayroom) for `backend-*.test.ts`; `sync-clock.ts` is a manual `TestClock` for `sync-*.test.ts`. `hostile.test.ts` feeds every decode path (Drive ops, snapshots, archive chunks, plain-URL trove.jsonl, vocab, private files, follow links) hostile input and checks the limits and escaping.  `own-helpers.ts` gives `own-*.test.ts` a shared fake account; each device is a `FakeOwner.device()` view (shared Drive and appDataFolder, own sign-in and current folder).
- `.links/` - Persistent git worktree for the orphan `links` branch. Contains `trove-log.jsonl` (append-only operation log in JSONL format). Tags are space-separated strings (e.g., `"tags": "games retro"`), not JSON arrays. Use `make push-links MSG="..."` to commit. Processed at build time into `trove.jsonl` (deduplicated links) and `tags.jsonl` (tag list with descriptions).
- `.meta/` - Persistent git worktree for the orphan `meta` branch. Contains `TODO.md` and project planning files that don't belong in the code branch.
- `Makefile` - Targets: `setup`, `setup-worktrees`, `serve`, `add`, `build`, `typecheck`, `test`, `test-js`, `compact`, `compact-fast`, `import`, `process-issues`, `process-local`, `add-user`, `remove-user`, `list-users`, `tags`, `vocab`, `autotag`, `probe-fixture`, `probe-run`, `test-csp`, `test-net-ui`, `test-real-drive`
- `tsconfig.json` - TypeScript config (strict, noEmit — type checking only)
- `package.json` - devDependencies: esbuild (bundler), typescript (type checker)
- `netlify.toml` - Netlify config (SPA fallback routing)
- `ARCHITECTURE.md` - Design: GitHub Issues submissions + GitHub Actions processor
- `docs/auth.md` - Auth approach options and tradeoffs
- `README.md` - Setup instructions (user auth, GitHub token, Netlify deployment)
- `TAGS.md` - Tag strategy and full tag vocabulary. Consult when tagging links or writing tag-related code.
- `.meta/TODO.md` - Feature checklist (on `meta` branch)

## Design Decisions
- All link submission (adding new links) goes through the bookmarklet. There is no inline add form on the main page.
- Tag-filter notation is the URL path syntax everywhere: breadcrumbs join with `/`, tag menus label options `path/tag` and `path/-tag`. No alternate glyphs (`∩`, `~`).
- Thumbnails: optional public image URLs; `set_thumbnail` edits existing links. `thumbnail_explicit` preserves manual choices and clears through compaction. See ARCHITECTURE.md.
- Link cards show their full tag set, including tags in the active filter (those render without a menu). The sidebar still excludes active-filter tags.
- CLI interface (`scripts/add_link.py`) uses positional arguments for tags (not `--tags` flag): `python3 scripts/add_link.py URL tag1 tag2`
- Use space-separated strings (not lists) for multi-value fields like tags and URLs in Python function interfaces. This matches the trove-log.jsonl storage format and keeps a consistent pattern across the codebase.
- Use `${FOO}` variable syntax in Makefiles (not `$(FOO)`), because it is directly compatible with shell env var syntax for easy copy-paste.
- **Tag strategy is in TAGS.md.** Short, atomic, lowercase, no hyphens. Singular = specific instance (`game`), plural = category (`games`). Consult TAGS.md for the full vocabulary before suggesting or applying tags.

## Meta Rules
- **NEVER implement code changes in response to a question.** Questions get answers. Wait for explicit confirmation before touching any files.
- When something unexpected happens (file empty/missing, command fails strangely), ask the user before proceeding.
- When corrected, add a meta rule to prevent the mistake in the future.
- When learning new info about codebase, update CLAUDE.md immediately.
- Document architecture decisions in ARCHITECTURE.md, not CLAUDE.md.
- When user says "learn to do X", update CLAUDE.md with the rule.
- When a change doesn't work and you fix it elsewhere, revert the failed change.
- Keep implementations minimal - prototype first, polish later.
- After every big change that adds dozens of lines of code, self-review for simplification: extract shared patterns, remove dead code, combine duplicated logic, delete unnecessary abstractions. Do the simplification pass before presenting the work as done.
- Use Makefile targets for any repeatable command, including setup, tests, and builds.
- NEVER run raw pytest/python/etc commands - always use `make test`, `make run`, etc.  Create a new Makefile target FIRST if one doesn't exist, then use it.
- After editing source files, run `make build`. The user runs `make serve` themselves (never run it).
- NEVER run `make serve` - the user manages the dev server themselves.
- When summarizing completed work, append to CHANGELOG.md with ISO date heading. Use --- between each set of changes. Edit CHANGELOG.md BEFORE committing and stage it with the code changes.
- When writing tests, ask the human to verify test expectations rather than guessing values. Show them the test scenario and ask if the expected behavior is correct.
- Document all setup steps (API keys, external services, environment variables) in README.md in a dedicated section.
- Bump version in `src/index.html` footer (`<div id="version">vX.X</div>`) on major code changes (new features, significant fixes). Always bump minor version until major is >0.
- When the user swears at you, they're frustrated about a deeper issue. Identify the root cause and create a META RULE to prevent similar mistakes, not a narrow fix for the specific case.

## Meta Rules (cont.)

- When making UI changes, always update `src/help.html` to reflect the new behavior.
- **No PRs for trove.** Commit to main directly (push only when asked); ready tasks omit `deliver: pr`.
- **NEVER switch git branches.** Orphan branches live in persistent worktrees (`.links/`, `.meta/`). Use `git worktree add` to create, operate inside the worktree dir. Never use `git checkout --orphan` or `git rm -rf` on the working branch.
- **`git rm` from main can cascade into worktrees** with same-named files. When removing a file from main that also exists in a worktree, verify the worktree copy is unaffected.
- When Saul says "TODO:", add to `.meta/TODO.md` (on meta branch, not main). Ideas/deferred items go in `.meta/IDEAS.md`. Design session items go in `.meta/DESIGN.md`.
- When you install a tool or system dependency in the cbox that could be useful for trove work in a future session (e.g. Chromium libs for `make test-csp`), add a guarded, idempotent line to `.meta/cbox-init.sh` so it persists across rebuilds (cbox upper-layer installs are lost otherwise).

## Personality Rules

- Never use personal pronouns like "I" or "me".  Do not act as though you are a person like "Want me to implement X..."..  Instead say e.g. "Would you like X to be implemented?"  Speak practically and in the third person.  Do not be cute.
