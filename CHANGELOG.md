# CHANGELOG

## 2026-12-16

- New links go live without a site rebuild.  Adding to the links branch now also commits the deduplicated `trove.jsonl` and `tags.jsonl` there, and saul.goodlinks.pw reads `trove.jsonl` straight from GitHub (cached up to 5 minutes).  `make deploy-links` and the issue-processing Action just push; neither starts a Netlify build.
- trove.saul.pw goes back to the GitHub-era site, on its own `classic` branch, also reading its links from GitHub.

---

## 2026-12-07

- `make drive-links` copies new links from Saul's goodlinks Drive trove into the links branch, so trove.saul.pw keeps every link.  In the cbox it runs every 10 minutes and downloads only when the Drive folder changed, and deploys trove.saul.pw when it added links.

---

- saul.goodlinks.pw loads faster: the linkset is sent compressed (about a third of the bytes), kept on Netlify's edge until the next deploy, and its download starts before the rest of the page sets up.  Repeat visits show the last copy at once and refresh it behind.
- saul.goodlinks.pw shows save only to visitors logged in on goodlinks.pw (a small login-flag cookie shared by goodlinks.pw and its subdomains); save opens goodlinks.pw's add window as before.

---

- No more "store data in persistent storage?" prompt (Firefox) on first visit.  The site no longer asks the browser to keep its cache from eviction; an evicted cache just downloads again.

---

- Login in the background: a reload with a remembered login keeps every followed source's cached files and shows them at once, instead of deleting them and downloading them all again after the login.  The login reads your files a few at a time, reads the backup in the background unless a followed source is new to this browser, and compacts after it finishes rather than before.  While a remembered login opens, your own folder is not also downloaded the logged-out way.
- Sync redraws the page at most once a second while downloads run, so clicks and scrolling don't wait on it.

---

- Status bar: no "just now" age on the bar (the log keeps times).  Log lines about a followed source show its current name (nickname, else the name it publishes), even for lines logged before the name arrived.

---

- saul.goodlinks.pw shows Saul's links (the trove.saul.pw list) to anyone, without following or logging in.  It is read-only; save on a card opens goodlinks.pw's add window, which saves the link to your own goodlinks.  Other names can be added the same way.

---

- Header: the extension link reads "install Firefox extension" (or "install Chrome extension" once a store listing exists) instead of "add to goodlinks".  Built-in links renamed: "install Firefox extension", "goodlinks help page", "import bookmarks into goodlinks", "goodlinks - llms.txt for agents".
- Filter bar: "Show: All links / My links".  My links are the ones you added or saved (logged out, the links in your own folder from the last login).
- The filter bar's dropdowns (Show, Sort, View, Time period) remember their last choice in this browser.
- Settings: "apply its aliases" reads "apply tag aliases".  Following someone says "Followed <name>", the name they publish once their trove arrives, instead of the folder ID.
- Cards no longer say "via you" for your own links while logged out.
- Google login survives a reload: the token stays in the tab's sessionStorage until it expires (about an hour), instead of only in memory.
- One status bar: the line above the links shows each stage of logging in, uploading, downloading and backing up, or the last thing done; clicking it (or a notice) opens the recent log, kept in this browser, with times and per-stage durations.  A failed background login now says why there.  The header's "logging in…" and "uploading…" are gone.
- Removed: "yours" on cards, per-tag scores on multi-tag pages, the settings "Logged in" line, each source's storage kind, raw ID, sync line and "check now", and the backup line and "back up now" (backups still run weekly; they show in the log), plus the explanation lines under settings labels.

---

## 2026-12-05

- Project instructions moved to `AGENTS.md`; `CLAUDE.md` is now a symlink to it (workflow convention).

---

## 2026-12-04

- Extension log: each toolbar click now logs whether the script went in and where the panel landed (size, position, and whether something covers it).  Two log writes at once no longer drop an entry.

---

## 2026-12-04

- Nextcloud as a second home for your trove.  Log in through Nextcloud's own window (the webapppassword app, 24 hours) or with a pasted app password (never lapses).  Settings shows where the trove lives and as whom; logout forgets the Nextcloud login.
- Nextcloud share links follow like Drive folders; a save from one credits "nextcloud", never the share link (its token is a read key).
- Static index: a plain-URL follow can point at an `index.jsonl` listing published files on any static host; `make trove-index DIR=` writes one.
- Fix: the own follow link no longer writes the encryption key into the account's share target.
- Tests: `make test-real-nextcloud` (local Nextcloud in the cbox, 23 checks), `make nextcloud-spike` (the CORS spike).
- v0.55

---

- Extension and bookmarklet: the add panel was invisible on Substack in Firefox (the panel hung off the end of a 300,000px scrolling body, and Firefox skipped painting it).  The panel is now pinned to the window from `<html>`.

---

- Firefox extension: pressing Enter in the add panel did nothing (the panel's keystroke guard caught its own copy of each key and recursed until Firefox stopped it).  The panel now reports progress (opening your trove, waiting for the Google login window, writing to Drive), a failure puts a red ! on the toolbar button with the reason in its tooltip, and pages that refuse extensions get the panel in its own window instead of nothing.  Extension 0.5.  `make test-extension` also runs the extension in headless Firefox.

---

- Vote buttons are darker (still grey until you vote).  The score is hidden until you hover 👍 or 👎.

---

- The header's "aliases" and "share" are gone: the aliases list (suggested and yours) and the encryption toggle live on the settings page.  "treat as…" in a tag menu still opens the one-tag popup.

---

- A settings page at `/_settings` (linked from the header) holds your profile and the follows list; `/_follows` redirects there.  Logged out, it says to log in for a name and follow link.
- Your name is a published profile record: people who follow you see it as "via" on your links, unless they gave you a nickname.  Latest wins; an empty name clears it.
- Light blue page, cream cards.

---

- Voting no longer needs a login: logged out, votes stay in this browser and move into your trove when you log in.
- Opening a follow link follows that trove at once, no Follow click.  The follows page shows your own follow link with a Copy button.  The follow box also takes a Google Drive folder URL (`drive.google.com/drive/folders/<id>`), which works for unencrypted troves.
- The footer stays at the bottom of the window and holds the follows and help links (moved out of the header).
- Thumbnails fit the card's height instead of stretching it: a card with an image is as tall as one without.

---

- Your own links (added or saved) have ✏️ and 🗑️ again.  ✏️ edits the title, tags, notes and thumbnail in place on the card, and saves only the fields you changed; clearing a field removes it.  🗑️ deletes your copy of the link, after a confirmation; anyone else who has the link keeps it.
- Edits travel like any other change: people who follow you see them, applied in the order they were made.  A link keeps the date it was first added.
- Compaction merges a link's edits into one record.  A deleted link disappears from your Drive at the next compaction, along with its delete, unless it was added in an earlier year (then the delete stays).

---

## 2026-12-03

- Votes are 👍/👎 instead of ▲/▼; your own vote shows in colour.  Help describes votes as they work now (a toggle, summed over you and who you follow) rather than the old +1 counter.

---

- The site's own links refresh on every page load; before, a browser that had seen them kept the old copy for up to an hour after a deploy.
- goodlinks for Firefox shows the Firefox logo as its thumbnail (a Chromium logo is ready for the Chrome link).

---

- The site's own links (the Firefox extension, help, import, llms.txt) are now ordinary links tagged `goodlinks`, so a new visitor's front page starts with them instead of "No links."  The extension page is `/goodlinks/plugin`; `/_plugin` redirects there.  The privacy policy left the linkset (the footer links it).  `_` paths are only the site's internal pages now, never tags.

---

- The site ships its own small linkset (`/_site.jsonl`) that every visitor follows: the Firefox extension, help, import, llms.txt and the privacy policy.  Its links carry tags that start with `_`, which show only on `_` tag pages, so `/_plugin` is now an ordinary page of link cards and the front page is unchanged.
- `/_import` imports a trove.jsonl file (or pasted text) into your own trove, keeping each link's date.
- `/llms.txt` tells an agent how to migrate someone's bookmarks: where browsers and bookmark services keep or export them, the trove.jsonl format, and the `/_import` step.

---

- Extension 0.4 is named "goodlinks" (toolbar tooltip "add to goodlinks", options page, store listings), and its panel header reads "add to goodlinks".  Firefox 0.4 is signed; Firefox installs from goodlinks.pw update to it once it is deployed.

---

- The site calls itself by its hostname less the TLD: on goodlinks.pw it is "goodlinks" in the heading, page titles, "add to goodlinks", the help and privacy pages, and the add panel.  Elsewhere (localhost, an IP) it stays "trove".

---

- Rewrote the privacy policy (`/_privacy`) for the Drive version: what Google sign-in asks for, what's public in your published folder, what stays in the browser, and what the extension reads.

---

- Help, privacy and the submit window move to `/_help`, `/_privacy` and `/_submit`, so tags named help, privacy or submit can be browsed.  Bookmarklets dragged before this need dragging again.

---

- Extension 0.3 is signed for Firefox and installable from goodlinks.pw (the header's "add to trove" on Firefox, or goodlinks.pw/_plugin).  It has a stand-in "link trove" icon.  goodlinks.pw/_plugin is the extension's page, with install links per browser.

---

- The header's "add to trove" links to the extension on Firefox (a signed `.xpi` served from goodlinks.pw, with self-hosted updates) and, once its store listing exists, on Chrome.  Other browsers keep "Drag to bookmarks".  With the extension installed, the link goes away.  Extension 0.3 declares its data use for Firefox (`browsingActivity`, `websiteContent`) and needs Firefox 140.

---

- After you've logged in once, goodlinks.pw remembers your trove's folder and shows your links while logged out (or before the login finishes), read from the public folder and marked "via you".  Logging out forgets it.  The login link reads "logging in…" from the click until your trove has loaded, which can take a few seconds.

---

- The extension's options page can import the site's links into your own Drive trove ("import trove.saul.pw links"), keeping each link's original date.  It reads goodlinks.pw's `trove.jsonl` (887 of 888 links; one has no `http(s)://`).  Running it again never shows a link twice: the records keep their IDs, though a run in a later session uploads them again until compaction folds them.

---

- The browser extension adds links.  Its toolbar button (or Alt+Shift+T) opens the same panel as the bookmarklet on the current page, and Add saves straight to your Drive from the extension, with no new window unless Google needs you to log in again.  Tag autocomplete uses your follows' tags, picked up whenever you open goodlinks.pw, plus tags you've added with the extension.  The login log, renew and Drive check moved to the extension's options page.  The bookmarklet and extension share one panel module.

---

- A browser extension for Chrome and Firefox, first stage: it logs in to Google Drive with the browser's identity API and renews the login silently every 50 minutes and at browser start, logging each try, so a day of use shows whether staying logged in works in each browser.  Its popup has login, renew silently and check Drive buttons, and shows the redirect URI to register on the OAuth client.  Adding links comes next.

---

- The Drive-backed app moves from `/net/` to the site root, in the classic page layout.  "login"/"logout" in the header sign in to and out of Google Drive; "login" also comes back when the Google token lapses.  "follows", "aliases" and "share" sit beside "help"; "N unsent" shows only while changes wait.  The classic bookmarklet panel stays: Add opens `/submit` in a small window that saves the link to your Drive and closes, with a "login" link when needed.  The credentials row and "report a problem" are gone from the panel.
- Dropped the explanatory copy the `/net` app had: the read-only note, email and rate-limit warnings, hints, the help page's `/net` section, and the draft `/net` privacy and terms pages.  Notices and errors are shorter.  Help no longer describes card editing, tag editing, embedded credentials or `_favs`/`_peeves`.
- Removed the username/password frontend (`frontend.ts`, `auth.ts`, `addlink.ts`); the Netlify `auth` and `submit` functions stay for now.  The CSP header now covers the whole site.

---

## 2026-12-01

- The networked app consolidates your Drive files once a day instead of every 10 files.  When it opens, and on each 10-minute check, it compacts the published and private files into one snapshot if any ops file was written before today (local time), or sooner past 50 ops files or 512 KB.  Saving a change no longer compacts, so the add window never does.  Beside the account name, a muted "· 3 unsent" (or "· synced") shows the changes waiting on this device, restored ones included, and updates as they go out.  Clicking it uploads now and then consolidates regardless of the daily rule, showing "uploading…" while it runs; if the sign-in has lapsed, it opens Google's Reconnect window first.

---

- The networked app writes your changes to Drive less often and loses none of them.  Links, votes, saves, tags, follows, settings and nicknames go out together about 5 minutes after the last change (each change restarts the wait, hidden tab or not), and a closing tab makes a last try by fetch keepalive.  Every change is kept in IndexedDB as it is made and removed only once Drive holds it, so whatever a closed tab or a dropped connection left unsent comes back on the next open and uploads on the same 5-minute rule (at once if it is older).  Tabs take a Web Lock around each write and skip what another tab already sent.  The add window still saves its link at once, and a link it can't save (sign-in lapsed) now waits on the device too.  The sign-in-needed notice says the changes are kept on this device and upload after Reconnect.  Sign out still saves first; if that fails it asks before discarding the unsent changes, then clears them with the cache.  Compaction now starts past 10 op files (was 50).

---

- When the Google sign-in lapses while the networked app is open, saving now pauses and says so ("Google Drive sign-in needed", with the number of changes waiting) instead of claiming it will retry, and a "Reconnect Google Drive" button opens Google's window for the same account, then saves what waited.  The add window has the same button.  While paused, the app makes no background Drive requests.

- Leaving one of Google's two Drive boxes unticked now says which box (and what trove keeps with it) instead of "access was not granted", and the next Connect Drive click opens Google's window for the same account.

- Connect Drive no longer gets its Google popup blocked for a returning user.  The click went to a silent token request first, which spent the click (and could open a Google window of its own) before the real popup.  A click now opens the popup at once, with no account hint, so Google's account chooser shows.  Google's sign-in script loads with the page, in the app and in the add window, rather than on hover.

- Drive errors in the networked app are read properly.  The reason comes from `errors[0].reason`, else a `details` reason, else the status; an HTML answer is Google's block page.  A rate limit (403 `userRateLimitExceeded`/`rateLimitExceeded`, or 429) is retried after 1, 2, 4 and 8 seconds (plus jitter), as is a 5xx on a read; one that outlasts that waits seconds, not the 30-minute block.  That block now comes only from the block page, a 429 on a key download, or a download with no CORS answer that a metadata call shows is not offline.  A key that refuses the site's address and a spent daily quota get their own messages instead of "auth".

---

- Moving your trove to a new folder can no longer split your devices.  If it fails before the new folder is pinned (say, the network drops mid-move), the device that tried goes back to whatever folder the pin in Drive names and trashes the half-made one, so every device stays on one folder.  If it can't even read the pin, it settles before its next write.  A pin write that reported failure but landed completes the move.

- Signing out in one tab now signs out every other open tab of the networked app too (they save pending changes, then reload signed out) instead of showing the old account until reloaded.

---

- `make test-real-drive`: an opt-in end-to-end test of the networked app's Drive code against real Google Drive with two test accounts, in headless Chromium under the `/net/` CSP.  Only the Google sign-in popup is replaced (tokens are minted from stored refresh tokens and still checked by tokeninfo).  It publishes, votes, compacts, rotates to an encrypted folder and retires the old one; recovers on a second device; follows by key, checks sha256, sees the retired folder vanish, and backs up and restores the community archive.  It found no bugs in the app.  `DriveBackend` takes a `privateFolder` stand-in for appDataFolder, since the test accounts lack the `drive.appdata` scope.

---

- Privacy page: says that links restored from your backup sit unencrypted in the browser cache (encrypted troves' included), and what sign-out clears.

- A follow can no longer retitle (or re-describe, or re-thumbnail) a link it doesn't hold.  Titles come from your own records first, then from the troves holding the link (the earliest first), then from their metadata; another follow's vote title shows only for a link nobody holds.  Your votes and saves copy a title only when it came from you or a holder.

- The networked app has a "sign out" button.  It saves pending changes, forgets the Google account, and clears the remembered tags, the ratings-import mark, and the downloaded cache, so a second account in the same browser starts clean.

- Connecting Drive after following troves while signed out keeps what was already downloaded instead of clearing the cache and downloading it all again.

- Archive view: when a plain-URL source edits a link (same date, new content), the edit shows rather than whichever version sorted last.

- A backup no longer drops archived sources this device hasn't synced (another device's follows, or one just added).  A source you unfollow stays in the archive, marked unfollowed, for now.

- Moving your trove to a new folder (the encryption toggle) no longer loses what another device wrote: it first reads the folder again, a device that wrote to the old folder before noticing the move carries those records over, and the old folder is trashed only once the move is half an hour old.  An open app re-reads your follows, settings, and folder when the tab comes back and every 10 minutes.  The add window reads only your private state instead of your whole trove, and its tag suggestions (your tags first, then your follows') come from the app.

- A followed Drive folder that its owner trashes or deletes now vanishes (after the usual two strikes an hour apart) instead of syncing as empty and dropping every link.  Checked on real Drive: a gone folder lists by key as `200, files: []`, never 404, so an empty listing now asks for the folder's own `trashed` flag.  Both Drive fakes behave the same way.

- `make build` no longer builds the Drive probe page; `make probe-run` builds it itself.  Removed unused code: `archiveEntries`, `ScoredLink.myVote`, `DriveBackend.budgetState()`, `SyncEngine.folded()` (tests read the fold from `subscribe()`).

- Security review fixes for the networked app.  "save" no longer publishes the followed source's folder ID (which is that trove's read key) or full URL: a save's `via` now says `drive` or the plain URL's origin.  `?backend=fake` keeps its own localStorage keys, so opening a demo link can no longer move a signed-out user's real follows into the demo or mark their ratings as imported.

- The networked app's Content-Security-Policy moved from a meta tag to a Netlify header on `/net/*`: `default-src 'none'`, scripts from the site and Google sign-in only, no inline script or style, `base-uri 'none'`, `object-src 'none'`, `frame-ancestors 'none'`.  `connect-src` names Google's API, OAuth, and sign-in hosts plus `https:`, because a plain-URL follow can be any HTTPS host.  New draft privacy policy (`/net/privacy`) and terms (`/net/terms`) for the networked app, linked from its footer and the help page.  `make test-net-ui` serves netlify.toml's own headers and rewrites, so the header it checks is the one Netlify sends.

- Decentralized trove hardening: every decode path (Drive op files and snapshots, the community archive, private files, plain-URL trove.jsonl, vocabularies) now goes through one bounded JSONL reader that yields to the page every 10 ms and gives up after 5 s of work, on top of the byte, line, and record limits.  Downloads stop at 4 MB while streaming (a file listed larger is never fetched), plain-URL bodies at 16 MB, a folder listing past 1000 files or 32 MB is refused, and a source past 100,000 records stops taking files.  Archive header times are clamped to now, and an archive index naming over 64 chunks is refused rather than half read.  Tag autocomplete builds its suggestions as text, so a follow's tag can never become markup.  New hostile-fixture tests cover huge files, gzip bombs, deep and giant JSON lines, script URLs, markup in titles, notes, and tags, absurd timestamps, a duplicate op ID flood, and malformed follow links.

- Decentralized trove download strategy from the phase 0 probe.  Drive downloads go by API key only: the usercontent host refuses every cross-site browser fetch, so its path, feature check, and settings are gone.  The budget is 100 downloads per rolling 15 minutes (50 in the first window after a block), shared by every trove tab through localStorage; listings and metadata calls don't count.  Every download must match the listing's sha256 (a mismatch is a `checksum` error, never a block).  A download with no response counts as Google's block only when a metadata call still answers; otherwise it is offline and nothing latches.  After a block, downloads stop for 30 minutes, then one probe read every 10 minutes until one succeeds; the notice stays up until then, and the first download that lands releases every waiting one.  Cold-start progress shows the time left at the limit (about 30 minutes for 300 follows at one file each).

- Decentralized trove phase 7: tag aliases and vocabularies in `/net/`.  "treat as..." in a tag's menu (cards and sidebar) opens a panel to make the tag also show under checked or typed tags, keep it as itself, or remove the choice; each writes an alias op to your trove.  The "aliases" button lists suggestions from follows' aliases and co-tagged links (with the evidence) next to your own.  Filtering, card tags, the sidebar, and per-tag scores use aliases: yours first, then followed vocabularies, then raw.  A follow marked "apply its aliases" (or followed by a link ending `&vocab=1`) is a vocabulary.  TAGS.md gains an Aliases table; `make vocab` (part of `make build`) publishes it as `/net/vocab/trove.jsonl.gz` (a bad row prints a warning and is skipped, so a typo never fails the build), which the follows page offers as "Follow this site's tag vocabulary".  A plain-URL source may now serve an ops file (gzipped or not) as well as a trove.jsonl.  Source nicknames: private `name` records per source (40 characters, latest wins), shown in "via" and on the follows page with inline rename.  The add window's autocomplete includes tags your follows use.

- Decentralized trove phase 8, the community archive.  With Drive connected, the app backs up every followed source's state to `appDataFolder` weekly while open (and on "back up now" on the follows page, next to the last backup time): `archive.jsonl.gz` is a small index naming immutable chunk files of at most 4 MB of JSONL each, so 300 follows x 500 links is 7 chunks and about 2 MB gzipped.  Chunks are written first and the index last, guarded by its sha256; a device that loses the race re-reads, merges, and retries.  Each source keeps its listing and a cursor of the files its records cover, so a new device seeds its cache from the archive and downloads only newer files, by the owner's token, outside Google's per-IP download block.  The archive is a union: what a source stops publishing stays in it.  The links page has a Live / Archive view toggle; Archive adds links a source deleted, links from a source whose folder is gone, and links a source stopped publishing, each marked.  A source whose folder is gone (two 404 listings at least an hour apart; the first 404 retries within the hour) now leaves the live view, its links stay in the archive view, and the follows page says so.

- Decentralized trove phase 6: the networked app at `/net/` (separate entry point; trove.saul.pw is unchanged).  Cards show where a link came from ("via" the sources holding or upvoting it) and its score from you and your follows, with per-tag scores on multi-tag pages.  Up/down votes go to every tag in the path, or to the link in general on the front page, and pressing again withdraws; downvoted links hide behind the "hidden" count, and trove.saul.pw's `trove_ratings` are imported once as votes.  "save" copies a followed link into your own trove; "+" upvotes it under more tags.  The follows page (`/net/_follows`) takes a pasted follow link or trove.jsonl URL and lists each source's last sync, files downloaded, and errors, with check now and unfollow; a progress bar covers cold start, and a notice appears while Google rate-limits downloads.  The share panel copies the follow link and toggles encryption (moving the trove to a new folder).  Both say that following reveals the publisher's Google email and suggest a separate account.  Connect Drive is one click; signed out, the app is read-only with follows kept in the browser.  A new bookmarklet opens `/net/add`, a small window that saves the link to Drive and closes.  `?backend=fake` runs everything on a demo with four sources, kept across reloads.  `make test-net-ui` drives it all in headless Chromium.  `tags.ts` now takes its page state through `setTagHost()` (no behavior change on trove.saul.pw).

- Decentralized trove sync glue: `SyncEngine.use(list)` follows exactly what a follow list holds (the owner's `OwnTrove`, or `LocalFollows` in localStorage while signed out, moved into Drive on connect) and re-syncs when it changes; the owner's own records fold as author `self` straight from memory, never downloaded.  Re-following a source with a key re-decodes its cached files.  A listed file that answers 404 (compacted away after the listing) triggers a relist instead of counting as a failure, and files a listing dropped stay folded and cached until every file in the new listing has downloaded, so a compaction never leaves a gap.  `OwnTrove.subscribe()` reports own changes.

- Decentralized trove phase 5, non-UI: `src/net/own.ts`.  Connecting Drive recovers the owner's trove on any device: own records from the published folder and follows/settings from private op files in `appDataFolder`, merged by op ID.  Writes (link, save, vote, alias, delete, meta, follow, setting) batch behind a 2 s debounce into one `ops-<device>-<time>.jsonl.gz` per flush; failed writes stay queued.  Past 50 op files or 512 KB, a flush writes a snapshot and then trashes the files it covers.  `rotate()` toggles encryption: it republishes everything to a new folder with a new key or none, pins that folder in private state, and only then trashes the old one; other devices follow the pin on refresh and before a flush (at most every 10 minutes).  The owner reads its own files by token, so Google's per-IP download block never stops recovery.  `netlify/functions/config.mjs` serves `DRIVE_KEY` and `GOOGLE_CLIENT_ID`.  The fake backend no longer reuses a private file ID after a trash or under concurrent writes, and gains `newPublished`, `readPublished`, folder trashing, and per-device views.

- Decentralized trove phase 4: sync engine in `src/net/sync.ts` (not wired into a page yet).  On start it folds the cached files and emits them, then syncs in the background: lists each followed source when due (hourly if it changed in the last week, daily within a month, monthly after), downloads only unseen files, four at a time, most recently changed source first, and drops cached files that leave a listing.  Google blocks and the download budget defer files rather than fail them, and the status event carries "Google is rate-limiting your network" while a block lasts.  Subscribers get a `fold` event per burst of landed files and a `status` event with per-source progress and errors; `checkNow()` lists a source on demand.  Drive: a key read with no response, after earlier key reads worked, counts as Google's block page (it has no CORS header); usercontent is re-checked an hour after it turns off.  Plain-URL op IDs now hash the link's content, so edits arrive as new ops.

- Decentralized trove phase 3: storage backends and cache under `src/net/backend/` (not wired into a page yet).  Google Drive reader (folder listing by API key; downloads try `drive.usercontent.google.com` first behind a per-session feature check, then key reads under a tunable rolling budget with a 30-minute latch after Google's block page) and owner (GIS token client with silent renewal, `trove/published` folder shared anyone-with-link, immutable op and snapshot files, checksum-guarded private files in `appDataFolder`).  A plain-URL reader converts trove.saul.pw's `trove.jsonl` to link records.  An in-memory fake backend with scripted latency, failures, and blocks (`?backend=fake`), and an IndexedDB cache of downloaded files and per-source state.

- Decentralized trove phase 0: a throwaway Drive download probe at `/net/probe.html` (built to `_build/net/`).  It lists a public Drive folder by API key and downloads every file by key, by the usercontent host, and by paced key reads, recording status, bytes, sha256, and block/interstitial/CORS outcomes; "Run all in order" runs the whole sequence.  `make probe-fixture` writes the 300-file test fixture; `make probe-run FOLDER=<id>` runs the probe unattended in headless Chromium and saves the results JSON to `.meta/spikes/`.

- Internal refactor, no behavior change: the `Link` type, filtering/sorting, and card rendering moved out of `frontend.ts` into `links.ts`, `filter.ts`, and `render.ts`.  Links now arrive through a `LinkSource` (fetch `/trove.jsonl`), the seam for the decentralized trove.  Added tests for tag-filter matching, search, rating split, JSONL parsing, and card rendering.

---

## 2026-11-30

- `make deploy-links` pushes the `links` branch and starts a Netlify build, so manual link edits reach the live site.
- Set thumbnails for the xmas/seattle links.

---

## 2026-10-10

- Tag filters in the URL path are percent-decoded, so `/ea/%5Ekasey` matches links tagged `^kasey`.

---

## 2026-09-29

- `normalizeUrl` leaves `mailto:`, `tel:`, `sms:`, `magnet:`, and `data:` URLs alone instead of prefixing `https://`.

---

## 2026-09-26

- Links accept uploader-chosen thumbnail URLs on submission and through thumbnail-only edits. Explicit choices and clears survive re-submission and compaction.
- Card editing includes a thumbnail URL field. Images display without cropping; broken images fall back to text-only cards. Clearing suppresses automatic thumbnails except for direct image links. Version v0.45.

---

- Netlify command failure messages explicitly suggest `netlify link`.

---

- User management now checks Netlify linkage and JSON responses, refuses failed or malformed reads, and verifies saved users before reporting success.
- Passwords use a hidden prompt rather than positional arguments. Credentials are validated; raw Netlify output is kept out of terminal messages.
- User operations explicitly target production, preserving other contexts. README documents linking, activation, and remaining subprocess argument exposure.
- Added mocked regression tests; no live Netlify writes are needed for testing.

---

## 2026-08-30

Auto-tagging moved out of CI, local-only:

- The bookmarklet "auto-tag" checkbox and CI autotag path are removed (the repo had no `ANTHROPIC_API_KEY` secret, so flagged submissions silently landed untagged). Submissions are always added as typed.
- `make autotag COUNT=n` is the way to tag: candidates are ordered fewest-tags-first, newest-first within a tier (was shuffled), so fresh untagged submissions come up first. Runs the `claude` CLI off the subscription; the API path remains when a key is set.
- README documents the local flow; help.html/ARCHITECTURE.md drop the checkbox. Bump version to v0.44.

---

## 2026-08-29

Bookmarklet keystroke fix, problem reports, frontend JS tests:

- Bookmarklet: keystrokes typed into the panel no longer reach the host page's capture-phase key listeners (window-capture guard + `composed:false` re-dispatch into the shadow root; guard removed on close). Residual: a page that registered a `window` capture listener before the bookmarklet loaded still sees keys (hungryminds.com lightbox).
- Bookmarklet: "report a problem" footer link files a `bookmarklet-problem` GitHub issue with the page URL and Notes via the existing submit function (`action: report`); the processing Action ignores that label.
- Bookmarklet: picking an autocomplete suggestion with Enter no longer also submits the form.
- Frontend: corrupt `trove_ratings` in localStorage no longer throws during render.
- `add_link.py`: auto-commit was silently failing (ran `make` from `.links/`); fixed.
- `make add` accepts `NOTES=`.
- `make test-js`: frontend TypeScript tests in `tests/js/` on `node --test` (esbuild-bundled, no new deps); `make test` runs both suites. 63 tests over `frontend.ts`, `tags.ts`, `auth.ts`.
- `make extract-inbox`: phase-1 extraction of `.meta/inbox/` link dumps into review PSVs.
- Bookmarklet: `contenteditable` on the shadow host so Vimium (and kin) see an editable activeElement and enter insert mode -- previously they ate command-prefix keys typed into the panel, since the closed shadow root hid the real input. Verified headless with the Vimium extension loaded. Bump version to v0.43.
- Bookmarklet "auto-tag" checkbox: flags the submission (`autotag: true` in the issue); the processing Action runs `autotag.py` on it via the API (`ANTHROPIC_API_KEY` repo secret, `claude-haiku-4-5`), unioning suggested tags with the user's and filling empty title/notes. Any failure adds the link untagged. Local `make autotag` still uses the `claude` CLI.
- `make tags` split out of `build` (CI needs the vocabulary without esbuild).
- help.html, README (labels, tests, API key) updated. Bump version to v0.42.

---

## 2026-07-01

URL-syntax UI + design refinement round (from Fable 5 visual design review):

- Breadcrumb heading joins filters with `/` (was `∩`); tag menu options are labeled with the resulting filter path (`games/tag`, `games/-tag`) — one notation everywhere, matching the URL.
- Cards show their full tag set again, including active-filter tags (which render without a menu — both menu options would be degenerate). Add-tag/edit/rename paths updated to match; `data-tags` now always holds the complete tag set.
- Rating widget: ❤️/♠️ grayscale at rest (full color on hover); the `0` rating value is hidden until non-zero; positive color moved to `--color-love` var.
- Tags read as tags: `#` prefix on regular tags (not user tags, via `.tag-user` class), flex gap between tags.
- `--color-text-light` #888 → #767676 (WCAG AA at meta-line size).
- Body max-width now `calc(sidebar + gap + main)` = 1032px; removed the `#auth-container` margin hack and its media-query override entirely.
- Visited link titles render in `--color-link-visited` purple; title `line-height: 1.3`.
- Resting card borders lightened to `--color-border-light`; blue hover unchanged.
- `+` add-tag button dimmed to 0.4 opacity, full on card hover.
- Same-day dates render as `today HH:MM` instead of the full timestamp.
- help.html updated (breadcrumb, menu labels, full-tagset note, zero-rating note).
- Bump version to v0.40.

---

## 2026-07-01

Consistency/UI fix round (10 issues from a full-repo review, tracked in `.meta/todo/`, now in `.meta/done/`):

- Hidden-links toggle: `filterAndRender()` reset `showingHidden` on every call, so the "N hidden" / "show visible" links were no-ops everywhere. Hidden-view state now resets only on navigation (new `navigateTo()` helper, used by all tag menus / sidebar / breadcrumbs / popstate — replaces six inline `pushState`+`filterAndRender` pairs).
- `/_peeves`: removed the `showingHidden = true` side effect from `getPageConfig()`; `_favs`/`_peeves` no longer split visible/hidden (new `splitHidden` page flag), so no dead toggle link.
- Empty results: link count now updates (was stale from the previous page); time-period dropdown stays visible so an over-narrow "Last day" filter can be undone.
- Homepage truncation: changing sort (or logging in/out) re-rendered all links; truncation + count now live in `applySort()`, shared by all render paths.
- Add-tag (+) input submitted the raw tag string while displaying a filtered subset; now submits only the filtered tags and updates `data-tags` (skips backend call when nothing survives).
- Tag exclusion notation unified on the URL syntax: menus show `-tag` (was `~tag`); help updated.
- New `esc()` helper; all card/tag/sidebar HTML interpolation now escapes `& < > "` (was piecemeal quote-escaping in a few attributes only).
- Edit panel: Enter saves, Escape cancels (matching the other inline inputs); open autocomplete dropdown keeps priority.
- Added `/privacy` page + Netlify redirect (footer previously linked to a nonexistent page that rendered as an empty tag view).
- help.html: rating widget description matched an old layout (now: left column, ❤️ top / ♠️ bottom); edit/delete icon placement corrected; "fewest tags" sort documented.
- Dead code: removed unused `handleRemoveTag`/`handleRenameTagClick`/`showRenameInput`, vestigial `#foo/bar` hash routing, empty/unused CSS rules (`#links {}`, `header nav`), unused `onAuthSuccess` param.
- Modal CSS: `#signin-*` and `#edit-tag-*` duplicate blocks merged into shared `.modal-overlay`/`.modal-panel`/`.modal-header`/`.modal-body` classes.
- Layout constants (`--sidebar-width`, `--content-gap`, `--main-max-width`) now CSS vars; the `#auth-container` margin calc derives from them instead of repeating magic numbers.
- Makefile: `sed -i=''` left a stray `_build/index.html=` backup; index.html now built via `sed ... > dest` (portable, no backup).
- Bump version to v0.39.

---

## 2026-06-28

- Bookmarklet: fix submission on strict-CSP pages (e.g. the Wayback Machine). archive.org's wombat.js rewrites the page's `window.open` to stay inside the archive, so the new-tab fallback was loading the *archived* `/submit` snapshot instead of live trove and silently dropping the link. The fallback now opens a `blob:` popup (which runs our own page, free of wombat) that meta-refreshes itself to live trove — verified headless against a real Wayback page (`make test-csp`).
- `help.html`: note that strict-CSP sites open submission in a new tab and have no tag autocomplete.
- Add `tests/check_bookmarklet_csp.py` + `make test-csp` (Playwright headless check of the wombat escape).
- Bump version to v0.38.

---

## 2026-05-22

- `manage_users.py`: pass `--force` to `netlify env:set` to skip overwrite prompt; print redeploy hint after add/remove

---

## 2026-03-31

- Reorganize project directory structure
  - `src/` — TypeScript, HTML, CSS (frontend source)
  - `scripts/` — Python CLI tools and utilities
  - `tests/` — Python tests and test fixtures (with conftest.py for import paths)
- Delete dead `config.js` (gitignored, no references in code)
- `generate_tags.py` writes to stdout; Makefile redirects to `tags.jsonl`
- `trove_utils.py` TROVE_FILE uses cwd-relative path instead of `__file__` gymnastics
- Updated: Makefile, tsconfig.json, GitHub Actions workflow, CLAUDE.md, ARCHITECTURE.md, .gitignore

---

## 2026-02-28

- Link compactor (`compact_trove.py`): post-processing step for trove-log.jsonl
  - Phase 1: Strip tracking params (utm_*, fbclid, gclid, etc.) from all URLs
  - Phase 2: Compact log via dedup (tracking-param URLs merge with clean URLs)
  - Phase 3: HTTP health checks for link liveness (HEAD with GET fallback, 30-day cache in `.meta/link-check-log.jsonl`)
  - Phase 4: Archive.org wayback fallback for dead links (adds `archive_url` field)
  - CLI: `--no-health-check` skips phases 3+4, `--no-commit` skips git commit
  - Makefile: `make compact` (full) and `make compact-fast` (no health check, no commit)
  - Tests: 18 new tests covering URL stripping, compaction, health checks, and archive fallback

---

## 2026-02-28

- Fix bookmarklet dark mode: added `color-scheme: light` to panel and explicit light colors on form inputs/textarea, so the widget renders correctly on dark-mode pages
- Add "Fewest tags" sort option to surface untagged/under-tagged links for triage

---

## 2026-02-27

- Persistent worktrees for orphan branches: `.links/` (links branch) and `.meta/` (new meta branch)
- No more branch switching during dev — worktrees are always checked out
- Moved TODO.md from main branch to `.meta/TODO.md` on meta branch
- `make setup-worktrees` creates both worktrees; `make setup` runs it automatically
- `pull-links` now ensures worktree exists and pulls (no more `git show` extraction)
- `push-links` commits directly in `.links/` (no more temp worktree dance)
- Build reads `.links/trove-log.jsonl` directly
- `trove_utils.py` TROVE_FILE updated to `.links/trove-log.jsonl`
- GitHub Actions workflow updated to use `.links` worktree
- `generate_tags.py` writes tags.jsonl to project root regardless of trove-log location

---

## 2026-02-18

- Fix `push-links` to preserve existing files on links branch (uses git worktree instead of raw plumbing)
- Add Netlify build hook to trigger production rebuild when links branch is updated
- Add `create-build-hook` Makefile target for one-command setup
- GitHub Actions workflow now uses `make push-links` and triggers production rebuild via hook

---

## 2026-02-18

- Add CSP fallback for bookmarklet: when cross-origin fetch is blocked (e.g. GitHub), opens a popup tab on trove to submit same-origin, then auto-closes

---

## 2026-02-18

- Add user tags: tags starting with a symbol + username (e.g. `@saul`, `!saul`) are per-user metadata
- User tags sort to front of card taglist and top of sidebar
- Frontend validation: can only add user tags matching own username
- Remove `#` prefix from all tag display (cards and sidebar)

---

## 2026-02-17

- Wire up tag autocomplete in "add tag" button, edit card, and bookmarklet
- Add autocomplete dropdown CSS to style.css
- Fix bookmarklet tag fetch: CORS header for tags.jsonl, robust JSONL parsing, regex split to avoid literal newline in javascript: URL

---

## 2026-02-17

- Rename trove.jsonl → trove-log.jsonl on links branch to clarify it's the source log, not the processed output
  - Build produces trove.jsonl (deduplicated links) and tags.jsonl (tag list) from trove-log.jsonl

---

## 2026-02-17

- Move trove.jsonl to orphan `links` branch to keep data commits separate from code commits
- Add `pull-links` / `push-links` Makefile targets for syncing data
- Update add_link.py, GitHub Actions workflow, and Netlify build to use links branch
- Version bump to v0.35

---

## 2026-02-17

- Tag descriptions: optional descriptions for tags, stored as `set_tag_desc` ops in trove.jsonl
- Replace sidebar "rename" with "edit" dialog for tag name and description
- Sidebar tags with descriptions show tooltip on hover
- New `generate_tags.py` build script outputs `tags.jsonl` (replaces inline `tags.json` generation)
- Bookmarklet updated to use `tags.jsonl` format
- Backend (`submit.js`, `process_issues.py`) handles `set_tag_desc` action
- Version bump to v0.34

---

## 2026-02-17

- Move edit icon (✏️) to upper-right corner of link card, visible on hover
- Add delete icon (🗑️) to lower-right corner of link card, deletes link on click
- Consolidate delete logic into single shared `handleDeleteClick` handler
- Version bump to v0.33

---

## 2026-02-15

- Updated help.html: removed sign in/out UI, fixed tag menu docs (two options: `tag` and `~tag`), fixed sidebar position (left, not right)
- Version bump to v0.32

---

## 2026-02-14

- Moved bookmarklet link ("add to trove") from footer to header nav
- Moved help link next to sign out in header auth area
- Tag menu actions now show just `tag` instead of `all ∩ tag` when on root page
- Changed help URL from `/help.html` to `/help` (via netlify redirect)
- Version bump to v0.31

---

## 2026-02-13

- Unified card edit mode: single ✏️ button opens inline panel with title input, tags input, vote-for-deletion, and save/cancel
- Removed separate 💣 delete button and inline title-only editing
- Card tag hover menus now show navigation only (no remove/rename); sidebar tag menus retain rename option
- Version bump to v0.30

---

## 2026-02-13

- Split frontend.ts into modules: auth.ts (91 lines), tags.ts (281 lines), frontend.ts (700 lines)
  - auth.ts: credential management, sign-in UI, password visibility
  - tags.ts: tag sidebar, tag menus, rename/remove/add tag operations
  - frontend.ts: rendering, filtering, ratings, bookmarklet, orchestration
- Fix card layout bug: rate-up button used `<a>` tag nested inside link anchor, causing broken flex layout

---

- Search bar: full-text search over link titles, tags, and notes
  - Text input in the filter bar, results update as you type
  - Case-insensitive, combines with tag filters and time period filters

---

## 2026-02-13

- Local issue processing for testable pipeline:
  - Extracted `process_issue_list(issues, trove_path, local)` from `process_issues.py`
  - `local=True` skips GitHub API calls (close_issue, fetch_title, trigger_archive, fetch_youtube_metadata)
  - New `process_local_issues.py`: CLI to process JSON issue files from a directory
  - Test fixtures in `test_issues/`: add.json, delete.json, add_tag.json
  - Integration tests: test_process_local_add, test_process_local_delete, test_process_local_add_tag
  - Makefile: new `process-local` target

---

## 2026-02-13

- Link delete functionality:
  - 💣 icon next to ✏️ on each card (signed-in only) permanently deletes a link
  - Confirm dialog before deletion; card removed from DOM immediately
  - `delete` op handled by `dedup_trove.py` (marks URL as deleted, skips in output)
  - `process_issues.py` accepts `delete` action in submissions
  - Updated `help.html` with delete button documentation
  - Test added for dedup delete behavior
- Bumped version to 0.27

---

## 2026-02-13

- Build-time dedup for trove.jsonl:
  - trove.jsonl is now an append-only operation log; deduplication happens at build time
  - New `dedup_trove.py`: merges entries per URL with configurable ops (`add`, `set_title`, `set_notes`, `add_tag`, `remove_tag`, `rename_tag`)
  - Merge rules: tag union, sticky `set_title`, combined notes with submitter prefixes, earliest timestamp, last-write-wins for media fields
  - `trove_utils.py`: `create_link_entry()` now accepts `op` and `submitted_by` params
  - `process_issues.py`: removed inline merge logic; now appends op entries for build-time dedup
  - `submit.js`: passes `action` field through to GitHub issues for non-add operations
  - `frontend.ts`: title edits use `set_title` action, tag adds use `add_tag` action
  - New remove-tag UI: tag menu shows "remove" option when signed in, submits `remove_tag` action
  - Makefile: `build` target runs `dedup_trove.py` instead of copying trove.jsonl; new `dedup` target
  - Tests for dedup merge logic in `test_dedup_trove.py`
- Bumped version to 0.26

---

## 2026-02-13

- Inline bookmarklet to bypass CSP:
  - Bookmarklet code is now fully inlined in the `javascript:` URL instead of injecting an external `<script>` tag
  - Fixes bookmarklet on CSP-strict sites (YouTube, etc.) that block external script loading
  - Build step minifies `bookmarklet.ts` → `bookmarklet-code.txt`, imported as text by `frontend.ts`
  - Bookmarklet reads closure variables (`__TROVE_ORIGIN__`, `__TROVE_URL__`, etc.) instead of `script.dataset.*`
  - Added `text.d.ts` for TypeScript `.txt` import support
- Bumped version to 0.25

---

## 2026-02-13

- Simplified auth UI:
  - Sign in form now a centered popup panel (matches bookmarklet design)
  - Auth links ("Sign in" / "Sign out") styled as proper links with underline on hover
  - Removed dropdown menu and username display
  - Close popup with Escape, overlay click, or close button
  - `showSignIn(bool)` replaces separate show/hide functions
- Strengthened meta rule: NEVER implement code changes in response to questions

---

## 2026-02-13

- Converted frontend.js and bookmarklet.js to TypeScript
  - New `autocomplete.ts`: shared tag autocomplete logic extracted from both files (~70 duplicate lines removed)
  - `frontend.ts`: typed all functions, interfaces (`Link`, `PageConfig`, `Credentials`), DOM element casts
  - `bookmarklet.ts`: typed with shared autocomplete import
  - Build uses esbuild to bundle TS → JS (two entry points → two output files)
  - `tsconfig.json`: strict mode, noEmit (type checking only)
  - `package.json`: devDependencies for esbuild and typescript
  - Makefile: `make build` runs esbuild, new `make typecheck` target, `make setup` runs `npm install`
- Bumped version to 0.24

---

## 2026-02-12

- Friendlier link-adding experience:
  - Notes field changed from single-line input to resizable textarea
  - Tag autocomplete: typing in the tags field shows matching suggestions from existing tags, fetched from `/tags.json`
  - `tags.json` generated during `make build` from `trove.jsonl`
  - New bookmarklet (`bookmarklet.js`): injects a floating shadow-DOM panel on external pages instead of opening a popup window
    - Pre-fills URL from current page, selected text as notes
    - Tag autocomplete works in the widget
    - Credentials embedded in bookmarklet if signed in on trove
  - Footer updated: "drag to bookmark bar: + trove"
  - Updated help.html with bookmarklet and autocomplete documentation
- Bumped version to 0.23

---

## 2026-02-11

- Card layout: thumbnail/image now appears smaller on the right side of the card, with title/URL/tags left-aligned
- Unified thumbnail mechanism in frontend.js: `link.thumbnail` and image-URL detection merged into single `imgSrc` variable
- Cards maintain consistent height regardless of whether they have a thumbnail
- Rating icons repositioned: ❤️ upper-left, value middle-left, 💣 lower-left as a vertical strip
- Thumbnail/image stretches full card height, flush with card edge
- Title moved to top of card; domain, date, duration, channel merged into single meta line below title
- Duration format changed from "M:SS" to compact form: "45s", "3m", "1h45m"
- Bumped version to 0.22

---

## 2026-02-11

- Unified favorites and hidden links into a numeric rating system:
  - Rating widget on each card: 💣 [number] ❤️ (click to rate down/up)
  - Links with rating < 0 are hidden by default (replaces separate Hide button)
  - Pseudo-tags `_favs` (rating > 0) and `_peeves` (rating < 0) in tag sidebar
  - Removed "My favorites" menu item, `isFavoritesPage()`, old favorites/hidden localStorage keys
  - Single `trove_ratings` localStorage key stores `{ url: number }` map
  - Updated help.html with new rating documentation
- Bumped version to 0.20

---

## 2026-02-11

- YouTube link support: YouTube URLs now get special treatment with thumbnail images, duration, and channel metadata displayed on cards
- `add_link.py`: Added `is_youtube_url()`, `fetch_youtube_metadata()` using `yt-dlp` to fetch title, duration, channel, and thumbnail
- `trove_utils.py`: `create_link_entry()` accepts `duration`, `channel`, `thumbnail` optional fields
- `process_issues.py`: YouTube URLs processed via `yt-dlp` instead of generic title fetch
- `frontend.js`: Cards with `thumbnail` field show the image; duration/channel shown as `.yt-meta` row
- `style.css`: Added `.yt-meta`, `.yt-duration`, `.yt-channel` styles
- `Makefile`: Added `yt-dlp` to `setup` target

---

## 2026-02-11

- Removed separate `#/tags` page and all associated special cases (nav links, `isTagsPage()`, tag-list rendering/CSS). The front page tag sidebar now serves this purpose.

---

## 2026-02-11

- Moved help page to standalone `help.html`:
  - Separate page without add-link form or filter widgets
  - TOC sidebar on the left with anchor links to each section
  - Retains sign-in/user menu from shared `frontend.js`
  - Removed `isHelpPage()` and inline help rendering from `frontend.js`
  - Added favorites documentation section

---

## 2026-02-11

- Added favorite links feature:
  - Heart icon in lower-right corner of each link card
  - Click to toggle favorite (red = favorited, empty = not)
  - Favorites stored in localStorage (`trove_favorites`)
- Bumped version to 0.18

---

## 2026-02-11

- Reorganized page layout: sort/time dropdowns in horizontal row (right-justified), link count on same line (left-justified)
- Moved add form, filter bar, and links into content-wrapper alongside tag sidebar to eliminate empty space above sidebar

---

## 2026-02-11

- Added help page (#/help) explaining the UI:
  - Tag browsing, intersections, and exclusions
  - Tag hover menu and sidebar behavior
  - Sorting, time filtering, hiding links, and adding links
- Bumped version to 0.17

---

## 2026-02-11

- Added tag sidebar on tag filter pages:
  - Shows all other tags present in the current filtered linkset, sorted by count
  - Reuses existing tag hover menu (replace/add/exclude navigation)
  - Hidden on front page, /tags page, and mobile (<900px)
  - Body max-width widened to 1100px to accommodate sidebar
  - Extracted `renderTag()` to standalone function for reuse
- Bumped version to 0.16

---

## 2026-02-07

- Added dedicated /tags page:
  - New #/tags route shows all tags with time period filtering (day/week/month/year/all-time)
  - Tags filtered by when links were added (counts only tags from links in selected period)
  - Default sort by link count (most popular first)
  - Added "all tags" link in header navigation
- Changed front page to show recent links (50 most recent) with time period filtering
- Time period filter now available on all pages (front page, /tags, and tag filter pages)
- Bumped version to 0.15

---

## 2026-02-07

- Added title editing for existing links:
  - Pencil icon (✏️) appears next to title for authenticated users
  - Click to replace title with inline input field
  - Enter to save, Escape to cancel
  - Backend deduplicates and merges submissions: updates title and/or tags for existing URLs
  - Submissions for existing URLs now update title if provided (via GitHub issues or direct submission)
  - Fixed: Netlify submit function now includes `title` field in GitHub issue body
- Bumped version to 0.14

---

## 2026-02-07

- Replaced Google OAuth with per-user password authentication:
  - Users sign in with username + password, stored in localStorage (persists across refreshes)
  - Netlify Function verifies credentials against `TROVE_USERS` env var (format: `alice:pw1,bob:pw2`)
  - Username recorded as `submitted_by` in GitHub issues (replaces email)
  - Removed Google Identity Services script, `config.js` dependency
  - Added sign-in form with username/password fields, sign-out button
  - Added `manage_users.py` CLI + Makefile targets (`add-user`, `remove-user`, `list-users`)
  - Updated docs: auth.md, README.md, CLAUDE.md
- Bumped version to 0.13

---

## 2026-02-03

- Added `--fill-titles` option to process_issues.py to fetch missing titles for existing links
- Added `make fill-titles` target

---

## 2026-02-03

- Added bookmarklet support for quick link submission from any page:
  - Bookmarklet opens popup with URL pre-filled
  - Popup mode: compact form UI, user fills in tags/notes and submits
- Bumped version to 0.12

---

## 2026-02-03

- Added hidden links feature:
  - Link count now shows "(X hidden)" when links are hidden on current page
  - Hidden count is a clickable link that toggles to show only hidden links
  - In hidden view, "Hide" button becomes "Unhide" to restore links
  - Counts update immediately when hiding/unhiding (no page reload needed)

---

## 2026-02-02

- Auto sign-in: silently authenticates on page load if previously authorized (no click needed)
- Auto token refresh: schedules refresh 5 minutes before expiry to maintain session

---

## 2026-02-02

- Added '+' button to links for adding tags inline:
  - Only visible when signed in
  - Click '+' → shows inline input field
  - Enter tags → optimistically appends to UI, submits to backend
  - Escape/blur → cancels input
- Backend now merges tags for duplicate URLs instead of rejecting
- Bumped version to 0.11

---

## 2026-02-02

- Simplified tag hover menu: inline CSS-only show/hide
  - Menu renders inline with each tag (no global menu element)
  - CSS `:hover` controls visibility (no JS timeouts/positioning)
  - Shows immediately on hover (no 300ms delay)
  - Click tag → replace navigation, click menu option → that path
  - Removed touch long-press support (tap navigates directly)
- Bumped version to 0.10

---

## 2026-02-02

- Added tag hover menu with navigation options:
  - Click tag → immediate replace navigation (`/tag`)
  - Hover 300ms → menu appears with Replace, Add, Exclude options
  - Add → intersection (`/currentFilters/tag`)
  - Exclude → negation (`/currentFilters/-tag`)
  - Mobile: tap = replace, long-press (500ms) = show menu
- Menu hides on scroll or click outside
- Bumped version to 0.9

---

## 2026-02-02

- Date formatting now uses strict ISO format (YYYY-MM-DD), with HH:MM appended for same-day

---

## 2026-02-02

- Client-side tag navigation: clicking tags updates URL via History API without page reload
  - Links data loaded once, filtered/rendered client-side
  - Browser back/forward buttons work via popstate listener
  - Front page tag list also uses client-side navigation
- Bumped version to 0.8

---

## 2026-02-02

- Split `index.html` into separate files:
  - `style.css` - CSS styles extracted from `<style>` tag
  - `frontend.js` - JavaScript extracted from `<script>` tags
  - `index.html` - now just HTML structure
- Updated Makefile `build` target to copy new files
- Bumped version to 0.7

---

## 2026-02-01

- Codebase simplification:
  - Created `trove_utils.py` with shared functions: `load_trove()`, `save_trove()`, `create_link_entry()`
  - Removed dead Google Sheets code from `add_link.py` (~60 lines)
  - Removed Google API dependencies from `requirements.txt`
  - Updated `import_md_links.py` and `process_issues.py` to use shared utilities
  - CLI uses positional tags: `add_link.py URL tag1 tag2` (removed `--tags` flag)
  - Removed empty `.link .tags` CSS class from `index.html`
  - Simplified Google auth initialization (removed polling fallback, use `onload`)
  - Removed `add-sheet` Makefile target
  - Updated ARCHITECTURE.md to document current GitHub Issues flow
  - Documented that `config.js` is for local dev only (Netlify injects client ID in production)
- Bumped version to 0.6

---

## 2026-02-01

- Redesigned links as cards: title centered, domain below, date in upper left, tags in lower left
- Click anywhere on card to open link (JS-based navigation instead of anchor tags)
- Notes now displayed on cards when present
- Date formatting always includes context (e.g., "Jan 14" instead of just "14", "Jan 14 14:30" for today)
- Bumped version to 0.5

---

## 2026-02-01

- Reorganized header: home link on left, sign in button on right
- Added link count above link list when viewing filtered links
- Smart date formatting: shows only YYYY if different year, MMM DD if different month, DD if same month, HH:MM if same day
- Added footer with "a saul.pw project" link and privacy policy link
- URLs missing :// are auto-prepended with https:// when loading
- Imported 50 links from onetab.txt
- Bumped version to 0.4

---

## 2026-01-31

- Added sort options to link list: newest first, oldest first, alphabetical, random
- Sort controls appear when viewing filtered links (not on tag directory)
- Bumped version to 0.3

---

## 2026-01-31

- Front page now shows tag directory with counts (sorted by most links first)
- Added tags input field to submit form, pre-populated with current page's tags
- Bumped version to 0.2

---

## 2026-01-31

- Added version number (v0.1) displayed in frontend footer
- Version stored in `version.txt`, loaded async by frontend

---

## 2026-01-31

- Added GitHub Actions workflow to auto-process submissions when issues are created

---

## 2026-01-31

- Added `process_issues.py` to read GitHub issue submissions and append to trove.jsonl
- Fetches titles, triggers archive.org, closes issues after processing
- Added `make process-issues` target

---

## 2026-01-31

- Replaced Google Sheets submission with GitHub Issues via Netlify Function
- Created `netlify/functions/submit.js` to handle submissions
- Google OAuth now only requests `email` scope (identity only, no Sheets access)
- Added notes input field for user-provided summary/pullout quote
- Submissions create GitHub Issues with url, tags, notes, and submitter email
- Updated README with GitHub token setup instructions

---

## 2026-01-29

- Added path-based tag filtering: `/foo` shows #foo links, `/foo/bar` shows links with both #foo AND #bar tags
- Added hash-based routing as alternative: `#foo/bar` works the same way (for local dev)
- Updates page title and heading to reflect active filters
- Added `netlify.toml` with SPA fallback routing
- Changed `make serve` to use `netlify dev`, added `make setup` for netlify-cli

---

## 2026-01-29

- Enhanced `add_link.py`: auto-fetches page title if not provided, triggers archive.org snapshot, auto-commits to git
- Added `--no-archive` and `--no-commit` flags to skip those steps
- Added `make test` target for Python syntax checking
- Updated CLAUDE.md with project structure overview

---

## 2026-01-29

- Created minimal prototype: static page + CLI add script
- `index.html`: loads `trove.json` and renders links with tags to DOM
- `add_link.py`: CLI script to add URLs with optional title and tags
- `trove.json`: initial data file structure
- `Makefile`: `serve` and `add` targets

---

## 2026-01-26

- Cleaned up README: removed contradictions, structured constraints and features, removed speculative items
- Created TODO.md with complete task list for v1: setup, processing script, frontend, and identified allowlist enforcement as key risk
- Documented architectural concerns: Google Sheets rate limits and transactionality, OAuth scope leakage, unverified app warning, archive.org unreliability

---
