# trove.saul.pw

This trove of links is a record of things that are interesting, or meaningful, or relevant in some context.

It's a fairly basic one-page-app webpage, and hopefully straightforward to implement with modest effort and modern tools.
By virtue of being a static website, it should require virtually no ongoing cost or maintenance.

- User submit links along with tags.
- `trove.saul.pw/puzzles` is a list of links tagged '#puzzles'.
- User can view lists of links by tags, sorted any number of ways.
- The interface feels really snappy because all filtering and data manipulation is done in the user's browser.

## Usage

```bash
# Start local server
make serve

# Add a link
make add URL="https://example.com"

# Add a link with title and tags
make add URL="https://example.com" TITLE="Example Site" TAGS="games puzzles"
```

Or use the script directly:
```bash
python3 add_link.py "https://example.com" games puzzles -t "Example Site"
```

## Bookmarklet

Add links from any page with a browser bookmarklet. Drag the "+ bookmarklet" link from the footer to your bookmarks bar.

Click the bookmarklet on any page → popup opens with URL pre-filled → add tags/notes → submit.

## Project Structure

- `index.html` - Static frontend
- `trove-log.jsonl` - Append-only operation log (JSONL format, on `links` branch)
- `trove_utils.py` - Shared Python utilities (load/save/create entries)
- `add_link.py` - CLI to add links locally
- `process_issues.py` - Process GitHub issue submissions
- `import_md_links.py` - One-time bulk import from markdown files
- `Makefile` - Build and dev commands
- `manage_users.py` - CLI to manage users in Netlify TROVE_USERS env var

## Features

- Sort by trove algorithm, most recent tag date, or random
- Trove Algorithm: #submissions + votes
- Local upvote/downvote/hide for sites, links, or link-tags (stored client-side)
- Filter by tag intersection (has/doesn't have another tag)
- Tags can have different link templates/styling
- Browser plugin to submit current page with selected text as pullout
- Long-term link archival via archive.org

## Tags

See [TAGS.md](TAGS.md) for the tag strategy and full tag vocabulary.

## Constraints

- The existence of a Tag implies a List; Links can have multiple Tags (likely fewer than 20 per link)
- The same tag can be on thousands of items.
- The full set of links is always downloaded (should be less than 10MB). At ~1KB per link, 1M links = 1GB — a lifetime of links fits comfortably in git.
- Allowlist of users (less than 100) will be able to submit links and tags initially.
- Anyone on the internet can view.
- Low write volume (max ~100 links/day).
- Read spikes (e.g. if it goes viral) are handled by static hosting.
- Minimal JS, small amount of CSS, compact list layout available.

## Setup

### Dependencies

```bash
make setup
```

This installs `netlify-cli` (npm) and `pytest` (pip).

### Tests

```bash
make test      # Python (pytest) + frontend TypeScript
make test-js   # frontend TypeScript only
```

The frontend tests live in `tests/js/` and run on Node's built-in test runner
(`node --test`); esbuild bundles them first, so `npm install` is the only setup.

### User Authentication

Users authenticate with a username and password. Credentials are stored in the `TROVE_USERS` Netlify environment variable.

1. In Netlify Dashboard → Site settings → Environment variables, add:
   - `TROVE_USERS`: Comma-separated `username:password` pairs (e.g., `alice:pw1,bob:pw2`)
2. For local dev, add to `.env` file:
   ```
   TROVE_USERS=testuser:testpass
   ```
3. Authenticate and link the CLI to the intended Netlify project, from this repository:
   ```console
   $ netlify login
   $ netlify link
   ```
4. Manage production users via CLI:
   ```console
   $ make add-user NAME=alice
   $ make remove-user NAME=alice
   $ make list-users
   ```
   Adding a user prompts for a hidden password; adding an existing username updates its password.
   Positional passwords and `PASS=` are no longer used. An interactive terminal is required.
   Usernames cannot contain colons or commas; passwords cannot contain commas.
   Neither may be empty, have surrounding whitespace, or contain control characters.
   Malformed or duplicate existing entries must be repaired in Netlify before using this tool.

   The tool checks project linkage, reads the production Functions value, and writes only the
   production context. Other contexts are left unchanged. Success requires a matching read-back;
   a verification failure can mean the write happened, so inspect Netlify before retrying.
   Redeploy after a verified change to activate it; the tool does not deploy automatically.
   Removing the last user is refused because Netlify's CLI does not reliably save an empty
   value. Clear the production value in the dashboard and redeploy instead.

   Hidden input keeps passwords out of shell history. Netlify's `env:set` still receives the
   full user list in subprocess arguments, visible to processes with sufficient permissions.
   CLI output is captured and not echoed because it can contain passwords. Use the Netlify
   dashboard instead when subprocess argument exposure is unacceptable.

### GitHub Token (for submissions)

Submissions create GitHub Issues via a Netlify Function.

1. Go to [GitHub Settings → Developer settings → Personal access tokens](https://github.com/settings/tokens)
2. Generate a new token (classic) with `repo` scope (or `public_repo` if public repo)
3. In Netlify Dashboard → Site settings → Environment variables, add:
   - `GITHUB_TOKEN`: Your personal access token
   - `GITHUB_REPO`: `owner/repo` format (e.g., `saul/26-trove`)
4. For local dev, create `.env` file:
   ```
   GITHUB_TOKEN=ghp_your_token_here
   GITHUB_REPO=saul/26-trove
   ```

Issues are labeled `submission` (link/tag operations, processed by the GitHub Action) or
`bookmarklet-problem` (reports from the bookmarklet's "report a problem" link, read by hand).
GitHub creates a missing label on first use; make one by hand if you want a specific color.

### Browser extension

`make extension` builds unpacked extensions into `_build/extension-chrome` and
`_build/extension-firefox`.  They log in with `identity.launchWebAuthFlow` on the
same OAuth web client as the site, so add their redirect URIs to that client's
Authorized redirect URIs:

- Chrome: `https://cehmdigkeelmelbpneanpmnmiaogionf.chromiumapp.org/`
- Firefox: the URI shown in the extension popup (`identity.getRedirectURL()`)

Chrome: chrome://extensions, Developer mode, Load unpacked.  Firefox:
about:debugging, This Firefox, Load Temporary Add-on (gone after a restart until
the add-on is signed).  The toolbar button or Alt+Shift+T opens the panel; the
extension's options page has the login log and the redirect URI.

Releases: Firefox signing needs `AMO_JWT_ISSUER` and `AMO_JWT_SECRET` (AMO
Developer Hub → Manage API Keys, after accepting the distribution agreement)
in `.meta/secrets/extension-stores-env`; `make extension-firefox-sign` signs
unlisted and writes `extension/release/`, served at `/ext/` with `updates.json`
for self-hosted updates.  `make extension-chrome-zip` builds the Web Store zip.
The store assigns its own extension ID, so add that ID's
`https://<id>.chromiumapp.org/` redirect URI to the OAuth client too.

### Google Drive (decentralized trove)

The app under `src/net/` reads public Drive folders by API key and
writes the signed-in owner's trove with an OAuth token.  `netlify/functions/config.mjs`
serves both IDs at `/.netlify/functions/config`, so the bundle carries neither.

1. In a Google Cloud project with the Drive API enabled:
   - Create an OAuth web client.  Add the site's origins (production, branch
     deploys, `http://localhost:8888`) as authorized JavaScript origins.
     Scopes: `openid email drive.file drive.appdata`.  In Testing mode only
     listed test users can sign in.
   - Create an API key restricted to the Drive API, with HTTP referrer
     restrictions for the same origins.
2. In Netlify Dashboard → Site settings → Environment variables, add:
   - `GOOGLE_CLIENT_ID`: the OAuth web client ID
   - `GOOGLE_API_KEY`: the API key

Both are public by design (they reach every browser); the referrer and API
restrictions are what protect the key.

`make test-real-drive` runs the Drive code against real Google Drive in
headless Chromium (opt-in, not part of `make test`).  It needs the API key in
`~/git/trove/.meta/secrets/google-api-key` (referrer `http://localhost:8888/*`)
and two test accounts' refresh tokens from grayroom's Cloud project:
`~/git/grayroom/.meta/secrets/google-test-{client,test1,saul}.json`.  Without
`drive.appdata` in those tokens' scope, private state goes to an unshared
`trove/private-test` folder instead of appDataFolder.  The run deletes
everything it created and makes about 7 anonymous downloads.

`make drive-links` copies links from Saul's Drive trove into the `links`
branch, so trove.saul.pw keeps every link.  It reads the published folder by
API key (sent with a `https://goodlinks.pw/` referer), appends an `add` line
for each live link or save whose URL `trove-log.jsonl` never named (a link
deleted from the log stays deleted), and commits to `.links/`; `make
deploy-links` publishes it.  It needs the follow link from the settings page
(the full URL, with the key when the folder is encrypted) in
`.meta/secrets/drive-follow-link`.

`scripts/drive_links_loop.sh` runs `make drive-links` every 10 minutes (one
per cbox, started by `.meta/cbox-init.sh`).  It downloads only when the
folder's listing changed since the last run, so it stays inside the Drive
download budget shared with the browser on the same network, and it logs
commits, deploys and errors to `~/.cache/trove/drive-links.log`.  Whenever the
local `links` branch is ahead of GitHub, it runs `make deploy-links`, so a
push that failed is retried next round.

### Nextcloud

The site needs no setup for Nextcloud: owners and followers talk to the
owner's server straight from the browser.  Each Nextcloud needs the
webapppassword app with the site's origin allowed; `src/_nextcloud.html`
(`/_nextcloud`) is the walkthrough for its admin.

For development, `make nextcloud-local` installs a local Nextcloud (Apache,
mod_php, SQLite) on `http://127.0.0.1:8080`: the tree lives in
`~/.cache/nextcloud`, webapppassword allows `https://goodlinks.pw` and
`http://localhost:8888`, and the generated admin and test-user passwords go
to `.meta/secrets/nextcloud-local-env`.  It is idempotent; `.meta/cbox-init.sh`
reruns it on cbox entry.  Then:

- `make test-real-nextcloud`: the real Nextcloud code against it in headless
  Chromium (two users, a second device, a stranger following, rotation,
  error cases); cleans up after itself.  About 15 s.
- `make nextcloud-spike`: the CORS spike, every request goodlinks makes, with
  results in `.meta/spikes/`.

### Auto-tagging

`make autotag COUNT=n` tags the least-tagged links (newest first) by fetching each
page and asking Claude for tags, a cleaned title, and notes.  It runs the `claude`
CLI off the local subscription, so it needs no API key; if `ANTHROPIC_API_KEY` is
set it uses the HTTP API instead.  Run it from a regular terminal after submitting
untagged links, then `make push-links` and `make deploy-links`.

### Netlify Deployment

The site auto-deploys from the main branch.  Link data needs no build: `make
push-links` writes `trove.jsonl` (deduplicated links) and `tags.jsonl` from
`trove-log.jsonl` into the `links` branch beside it, and trove.saul.pw and
saul.goodlinks.pw fetch them from
`https://raw.githubusercontent.com/saulpw/trove/links/`, which GitHub caches for
5 minutes.  So a link goes live when the `links` branch is pushed: the
issue-processing GitHub Action pushes after `make push-links`, and manual edits to
`.links/trove-log.jsonl` go live with `make push-links MSG="..."` followed by
`make deploy-links`.  `deploy-links` rebases onto GitHub's `links`, keeping the
local side of the generated files on a conflict, then regenerates and commits them
before pushing.

trove.saul.pw is its own Netlify site (`trovepw`), built from the `classic`
branch: the GitHub-era site as of `580e31c`, reading its data from GitHub.
goodlinks.pw (`goodlinks-pw`) builds from `main`.

Environment variables:
- `TROVE_USERS` - Comma-separated `username:password` pairs for auth
- `GITHUB_TOKEN` - GitHub PAT for creating issues
- `GITHUB_REPO` - Repository in `owner/repo` format
- `GOOGLE_CLIENT_ID`, `GOOGLE_API_KEY` - Google OAuth client and Drive API key for the decentralized trove

## Architecture

See [ARCHITECTURE.md](ARCHITECTURE.md).

1. **Netlify Function** — authenticated users submit links, creating GitHub Issues
2. **GitHub Action** (cron) — python script processes issues, calls archive.org, writes to canonical JSON/RSS, commits
3. **Netlify** — rebuilds static site on commit
4. **Frontend** — static HTML/CSS/JS loads JSON, populates DOM

## Example: trove.saul.pw/puzzles

I find a puzzle site, go to `trove.saul.pw/puzzles`, and submit the link.
I'm signed in with my username/password, so the submission goes to a Netlify Function that creates a GitHub Issue.
The next GitHub Action run processes it into `trove-log.jsonl` and commits, triggering a rebuild.
