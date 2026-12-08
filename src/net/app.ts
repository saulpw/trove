import bookmarkletCode from '../../_build/bookmarklet-code.txt';
import { filterLinksByTime, searchLinks, sortLinks, splitByRating, tagFiltersFromPath } from '../filter';
import { esc, isThumbnailUrl } from '../render';
import { applySiteName, siteName } from '../sitename';
import { handleAddTagClick, initSidebarTagMenu, initTagMenu, renderTagSidebar, setTagHost } from '../tags';
import { Cache, deleteStore, idbStore, memoryStore } from './backend/cache';
import { DEMO_FOLLOWS, DEMO_STORAGE_KEY, reloadDemo, type FakeBackend } from './backend/fake';
import { createBackend, isFake, loginLine, loginNextcloud, RoutedBackend, useGoogle } from './backend/index';
import { ncServer } from './backend/nextcloud';
import { PlainUrlBackend } from './backend/plainurl';
import { BUDGET_KEY } from './backend/rate';
import { BackendError, type Backend } from './backend/types';
import { backupNow, connectArchive, initArchive, viewLinks } from './archive-ui';
import { fold, type Folded } from './core/fold';
import { PROFILE_FIELDS, type LinkRec, type SaveRec } from './core/records';
import { formatFollow, parseFollow, sourceId, type FollowTarget } from './core/share';
import { earlyFetch, pinnedSite } from './pinned';
import { initAliasPanel } from './alias-panel';
import { renderNetCards } from './cards';
import { FOLLOWS_KEY, handOver, LocalFollows, NAMES_KEY, withVocab, type Follows } from './follows';
import {
  BASE, SETTINGS_PATH, SITE_LINKS, VOCAB_PATH, appPath, expandFor, myVotes, nextVote, progress, ratingsOf, ratingsToVotes, saveFields,
  profileNames, sourceLabel, tagNames, tagsInUse, voteTags, type NetLink,
} from './model';
import { NAME_MAX, OwnTrove, ROTATION_CHECK_MS, type OwnOptions } from './own';
import { idbQueue, queueDb } from './queue';
import { CHANNEL, forgetAccount, IMPORTED_KEY, loginMarked, markLogin, OWN_KEY, rememberedUser, rememberTags, storage } from './session';
import { StatusLog } from './statuslog';
import { initStatusUi, logSync, renderStatus } from './status-ui';
import { SELF, SyncEngine, type FollowList, type SyncStatus } from './sync';

const RATINGS_KEY = 'trove_ratings';
const FILTERS_KEY = 'trove-net-filters';
const FILTER_SELECTS = ['owner-select', 'sort-select', 'view-select', 'time-filter-select'];
const FIREFOX_EXTENSION = '/ext/trove.xpi';
const CHROME_EXTENSION = '';
const FAKE_DB = 'trove-net-fake';
const SIGNED_OUT = 'signed-out';

const $ = <T extends HTMLElement = HTMLElement>(id: string): T => document.getElementById(id) as T;

const kv = storage(location.search);
const log = new StatusLog(kv);
const fake = isFake(location.search);
const pinned = fake ? null : pinnedSite(location.origin);
const pinnedFetch = pinned && earlyFetch(pinned.url);
let backend: Backend;
let engine: SyncEngine;
const local = new LocalFollows(kv);
let follows: Follows = local;
let own: OwnTrove | null = null;
let folded: Folded = fold([]);
let status: SyncStatus = { sources: [], queued: 0, downloading: 0, blockedUntil: 0, notice: null };
let shown: NetLink[] = [];
/** URL of the card being edited; renders wait until it is saved or cancelled */
let editing: string | null = null;
let names: string[] = [];
let showingHidden = false;
let ownError = '';
/** the source just followed, named in the notice once its profile arrives */
let followed = '';
let aliasUi: ReturnType<typeof initAliasPanel>;
let channel: BroadcastChannel | null = null;
let ownOpts: OwnOptions = {};
let uploading = false;
let connecting = false;

/** The owner's folder from an earlier login, if any. */
function rememberedOwn(): FollowTarget | null {
  try { return parseFollow(kv?.getItem(OWN_KEY) ?? ''); } catch { return null; }
}

function rememberOwn(o: OwnTrove): void {
  const link = formatFollow(o.target, '');
  try { if (kv?.getItem(OWN_KEY) !== link) kv?.setItem(OWN_KEY, link); } catch { /* storage blocked */ }
}

const siteLinks: FollowTarget = { kind: 'url', url: `${location.origin}/${SITE_LINKS}` };

/** Every visitor follows the site's own linkset first (not on the fake backend, which has no web). */
function withSite(list: FollowList): FollowList {
  return {
    follows: () => (fake ? list.follows() : [{ target: siteLinks }, ...list.follows()]),
    subscribe: fn => list.subscribe(fn),
    ...(list.records ? { records: () => list.records!() } : {}),
  };
}

/** A remembered login still opening: the own folder waits for it, instead of downloading here and again by the login. */
let resuming = false;

/** Logged out: this browser's follows and votes, plus the owner's own folder read like any other source. */
const loggedOut: FollowList = withSite({
  follows: () => {
    const t = resuming ? null : rememberedOwn();
    return t ? [...local.follows(), { target: t }] : local.follows();
  },
  subscribe: fn => local.subscribe(fn),
  records: () => local.records(),
});

/** Logged out, the owner's folder read as a source. */
function ownSource(): string | undefined {
  const t = own ? null : rememberedOwn();
  return t ? sourceId(t) : undefined;
}

/** Held by the owner: own records, or the owner's folder while logged out. */
function isMine(l: NetLink): boolean {
  const s = ownSource();
  return l.mine || (!!s && l.holders.includes(s));
}

/** Logged out with a login on its way: what the cache holds stays followed alongside the browser's own list. */
function keepCached(list: FollowList, cached: readonly FollowTarget[]): FollowList {
  return {
    ...list,
    follows: () => {
      const own = list.follows();
      const ids = new Set(own.map(f => sourceId(f.target)));
      return [...own, ...cached.filter(t => !ids.has(sourceId(t))).map(target => ({ target }))];
    },
  };
}

/** Labels for sources: the owner's nicknames over the names sources publish; logged out, the owner's own folder reads as "you". */
function viaNames(): Map<string, string> {
  const names = new Map([...profileNames(folded), ...follows.names()]);
  const t = own ? null : rememberedOwn();
  if (t) names.set(sourceId(t), 'you');
  return names;
}

const filters = (): string[] => tagFiltersFromPath(appPath(location.pathname));
const onSettingsPage = (): boolean => appPath(location.pathname) === `/${SETTINGS_PATH}`;
const href = (path: string): string => `${BASE}${path || '/'}${location.search}`;
const appBase = (): string => `${location.origin}${BASE}/`;

function navigateTo(path: string): void {
  showingHidden = false;
  history.pushState(null, '', href(path));
  render();
}

function say(msg: string): void {
  ownError = msg;
  followed = '';
  renderBanner();
}

function needOwn(what: string): OwnTrove | null {
  if (!own) say(`Login to ${what}.`);
  return own;
}

function renderLinks(): void {
  if (editing && document.querySelector('.link.editing')) return;
  const tagFilter = filters();
  const tags = voteTags(tagFilter);
  const crumbs = [`<a href="${esc(href(''))}" data-nav="">${esc(siteName())}</a>`];
  tagFilter.forEach((t, i) => crumbs.push(`<a href="${esc(href('/' + tagFilter.slice(0, i + 1).join('/')))}" data-nav="/${esc(tagFilter.slice(0, i + 1).join('/'))}">${esc(t)}</a>`));
  document.querySelector('h1')!.innerHTML = crumbs.join(' <span class="breadcrumb-sep">/</span> ');
  document.title = tagFilter.length ? `${tagFilter.join('/')} - ${siteName()}` : siteName();

  const all = viewLinks(folded, tagFilter, { expand: expandFor(folded, follows.follows()), names: viaNames(), ownSource: ownSource() });
  names = tagNames(all);
  const period = $<HTMLSelectElement>('time-filter-select').value;
  const owned = $<HTMLSelectElement>('owner-select').value === 'mine' ? all.filter(isMine) : all;
  const matched = searchLinks(filterLinksByTime(owned, period), $<HTMLInputElement>('search-input').value);
  const { visible, hidden } = splitByRating(matched, ratingsOf(folded, matched, tags));
  const list = showingHidden ? hidden : visible;
  const sortBy = $<HTMLSelectElement>('sort-select').value;
  shown = sortBy === 'score' ? list : sortLinks(list, sortBy);

  const box = $('links');
  if (!shown.length) {
    box.innerHTML = `<div class="empty">${showingHidden ? 'No hidden links.' : 'No links.'}</div>`;
  } else {
    box.innerHTML = renderNetCards(shown, { votes: url => myVotes(folded, url, tags), signedIn: pinned ? loginMarked() : !!own, pinned: !!pinned });
  }
  renderTagSidebar(list, tagFilter);
  const n = shown.length;
  const toggle = showingHidden ? 'show visible' : hidden.length ? `${hidden.length} hidden` : '';
  $('link-count').innerHTML = `${n} link${n === 1 ? '' : 's'}${toggle ? ` (<a href="#" data-act="hidden">${toggle}</a>)` : ''}`;
}

/** Logged out, votes wait in this browser until login. */
function vote(el: HTMLElement, dir: 1 | -1): void {
  const o = own ?? local;
  const url = el.closest<HTMLElement>('.link')!.dataset.url!;
  const tags = voteTags(filters());
  const v = nextVote(myVotes(folded, url, tags), dir);
  const title = shown.find(l => l.url === url)?.copyTitle;
  for (const t of tags) o.vote(url, t, v, title);
}

function save(el: HTMLElement): void {
  const l = shown.find(x => x.url === el.closest<HTMLElement>('.link')!.dataset.url);
  if (pinned) {
    if (l) window.open(`${pinned.home}/_submit?${new URLSearchParams({ url: l.url, title: l.title ?? '', tags: l.tags ?? '', notes: l.notes ?? '' })}`, 'trove-submit', 'popup,width=420,height=240');
    return;
  }
  const o = needOwn('save links');
  if (!o) return;
  const f = l && saveFields(l);
  if (f) o.save(f);
}

/** The owner's own link or save for a URL, edits applied. */
function ownRec(url: string): LinkRec | SaveRec | undefined {
  const e = folded.entries.get(url)?.get(SELF);
  return e && !e.deleted ? e.rec : undefined;
}

function deleteLink(el: HTMLElement): void {
  const o = needOwn('delete links');
  const url = el.closest<HTMLElement>('.link')!.dataset.url!;
  if (o && ownRec(url) && confirm('Delete this link from your trove?')) o.deleteLink(url);
}

const EDIT_FIELDS = [['title', 'Title'], ['tags', 'space-separated tags'], ['desc', 'Notes'], ['thumb', 'Thumbnail image URL (blank to clear)']] as const;
type EditField = typeof EDIT_FIELDS[number][0];

function startEdit(el: HTMLElement): void {
  const card = el.closest<HTMLElement>('.link')!;
  const rec = ownRec(card.dataset.url!);
  if (!needOwn('edit links') || !rec || editing) return;
  editing = card.dataset.url!;
  card.classList.add('editing');
  const form = document.createElement('div');
  form.className = 'edit-form';
  form.innerHTML = EDIT_FIELDS.map(([k, label]) =>
    `<input class="edit-${k}-input" data-field="${k}" value="${esc(rec[k] ?? '')}" placeholder="${esc(label)}" aria-label="${esc(label)}"${k === 'thumb' ? ' type="url"' : ''}>`).join('')
    + `<div class="edit-card-actions"><button data-act="edit-save">Save</button><button data-act="edit-cancel">Cancel</button></div>`;
  card.querySelector('.card-left')!.replaceChildren(form);
  form.querySelector<HTMLInputElement>('input')!.focus();
  form.addEventListener('keydown', e => {
    if (e.key === 'Enter') { e.preventDefault(); saveEdit(form); }
    else if (e.key === 'Escape') endEdit();
  });
}

function endEdit(): void {
  editing = null;
  render();
}

/** One link record carrying only the fields that changed; a cleared field is ''. */
function saveEdit(form: HTMLElement): void {
  const o = own;
  const url = editing;
  const rec = url ? ownRec(url) : undefined;
  if (!o || !url || !rec) return endEdit();
  const value = (k: EditField) => form.querySelector<HTMLInputElement>(`[data-field="${k}"]`)!.value.trim();
  const thumbInput = form.querySelector<HTMLInputElement>('[data-field="thumb"]')!;
  thumbInput.setCustomValidity(value('thumb') && !isThumbnailUrl(value('thumb')) ? 'Use an HTTP(S) image URL without credentials.' : '');
  if (!thumbInput.reportValidity()) return;
  const changed: Partial<Record<EditField, string>> = {};
  for (const [k] of EDIT_FIELDS) {
    const v = k === 'tags' ? value(k).toLowerCase().split(/\s+/).filter(Boolean).join(' ') : value(k);
    if (v !== (rec[k] ?? '')) changed[k] = v;
  }
  try {
    if (Object.keys(changed).length) o.addLink({ url, ...changed });
  } catch {
    say('Those tags are not valid.');
    return;
  }
  endEdit();
}

function onLinksClick(e: Event): void {
  if ((e.target as HTMLElement).closest('.link.editing')) e.preventDefault();
  const el = (e.target as HTMLElement).closest<HTMLElement>('[data-act]');
  if (!el) return;
  e.preventDefault();
  e.stopPropagation();
  switch (el.dataset.act) {
    case 'up': vote(el, 1); break;
    case 'down': vote(el, -1); break;
    case 'save': save(el); break;
    case 'addtag': handleAddTagClick(e, el); break;
    case 'edit': startEdit(el); break;
    case 'delete': deleteLink(el); break;
    case 'edit-save': saveEdit(el.closest<HTMLElement>('.edit-form')!); break;
    case 'edit-cancel': endEdit(); break;
  }
}

function renderSettings(): void {
  if (document.activeElement?.classList.contains('rename-input')) return;
  document.querySelector('h1')!.innerHTML = `<a href="${esc(href(''))}" data-nav="">${esc(siteName())}</a> <span class="breadcrumb-sep">/</span> settings`;
  document.title = `settings - ${siteName()}`;
  renderProfile();
  const byId = new Map(status.sources.map(s => [s.id, s]));
  const names = viaNames();
  const rows = follows.follows().map(({ source, target }) => {
    const s = byId.get(source);
    const msg = s?.vanished ? 'folder gone (deleted or unshared); its links stay in the archive view' : s?.lastError?.message;
    const err = msg ? `<div class="source-error">${esc(msg)}</div>` : '';
    return `<li class="source" data-source="${esc(source)}">
      <div class="source-head"><strong class="source-name" data-act="rename" title="rename">${esc(sourceLabel(source, names))}</strong></div>${err}
      <div class="source-acts"><button data-act="rename">rename</button> <button data-act="vocab">${target.vocab ? 'stop applying tag aliases' : 'apply tag aliases'}</button> <button data-act="unfollow">unfollow</button></div>
    </li>`;
  });
  $('source-list').innerHTML = rows.join('') || '<li class="empty">Not following anyone yet.</li>';
  $('demo-follows').hidden = !fake;
  $('site-follow').hidden = fake;
  $('site-vocab').hidden = fake;
}

const ownName = (): string => folded.profiles.get(SELF)?.get('name')?.value ?? '';

function renderProfile(): void {
  const mine = own ? null : rememberedOwn();
  const link = own ? own.followLink(appBase()) : mine ? formatFollow(mine, appBase()) : '';
  $('my-follow').hidden = !link;
  $<HTMLInputElement>('my-follow-link').value = link;
  $('encrypt-row').hidden = !own;
  if (own && $('share-rotate-go').hidden) $<HTMLInputElement>('share-encrypt').checked = own.encrypted;
  $('profile-login').hidden = !!own;
  $('name-form').hidden = !own;
  const input = $<HTMLInputElement>('name-input');
  if (document.activeElement !== input) input.value = ownName();
}

function saveName(): void {
  const o = needOwn('set your name');
  const input = $<HTMLInputElement>('name-input');
  const name = input.value.trim().replace(/\s+/g, ' ');
  if (!o || name === ownName()) return;
  try {
    o.profile('name', name);
    say('');
  } catch {
    say(`Names are up to ${PROFILE_FIELDS.name} characters.`);
  }
  input.blur();
}

/** Inline rename: Enter saves (empty clears the nickname), Escape or leaving cancels. */
function startRename(row: HTMLElement, source: string): void {
  const head = row.querySelector<HTMLElement>('.source-name')!;
  const input = document.createElement('input');
  input.className = 'rename-input';
  input.maxLength = NAME_MAX;
  input.value = follows.names().get(source) ?? '';
  input.placeholder = sourceLabel(source);
  head.replaceWith(input);
  let finished = false;
  const done = (save: boolean) => {
    if (finished) return;
    finished = true;
    if (save) {
      try { follows.rename(source, input.value); say(''); } catch (e) { say((e as Error).message); }
    }
    input.remove();
    renderSettings();
  };
  input.addEventListener('keydown', e => {
    if (e.key === 'Enter') { e.preventDefault(); done(true); } else if (e.key === 'Escape') done(false);
  });
  input.addEventListener('blur', () => done(false));
  input.focus();
}

/** -> what happened, for the notice */
function followRaw(raw: string): string {
  const t = parseFollow(raw);
  if (!t) return 'That is not a follow link, a Drive folder, or an http(s) URL.';
  const mine = own?.target ?? rememberedOwn();
  if (mine && sourceId(mine) === sourceId(t)) return 'That is your own trove.';
  if (follows.follows().some(f => formatFollow(f.target, '') === formatFollow(t, ''))) return 'Already following.';
  follows.follow(t);
  followed = sourceId(t);
  return '';
}

/** The filter bar's dropdowns keep their last choice in this browser. */
function restoreFilters(): void {
  let saved: Record<string, string> = {};
  try { saved = JSON.parse(kv?.getItem(FILTERS_KEY) ?? '{}') ?? {}; } catch { /* storage blocked or bad */ }
  for (const id of FILTER_SELECTS) {
    const sel = $<HTMLSelectElement>(id);
    if ([...sel.options].some(o => o.value === saved[id])) sel.value = saved[id];
    sel.addEventListener('change', () => {
      saved[id] = sel.value;
      try { kv?.setItem(FILTERS_KEY, JSON.stringify(saved)); } catch { /* storage blocked */ }
    });
  }
}

function followInput(raw: string): void {
  const msg = followRaw(raw);
  if (!msg) $<HTMLInputElement>('follow-input').value = '';
  if (msg) say(msg); else renderBanner();
  renderSettings();
}

function onSettingsClick(e: Event): void {
  const el = (e.target as HTMLElement).closest<HTMLElement>('[data-act]');
  if (!el) return;
  const id = el.closest<HTMLElement>('[data-source]')?.dataset.source;
  const f = follows.follows().find(x => x.source === id);
  if (el.dataset.act === 'unfollow' && f) follows.unfollow(f.target);
  else if (el.dataset.act === 'rename' && f) startRename(el.closest<HTMLElement>('.source')!, f.source);
  else if (el.dataset.act === 'vocab' && f) follows.follow(withVocab(f.target, !f.target.vocab));
  else if (el.dataset.act === 'demo') $<HTMLInputElement>('follow-input').value = el.dataset.link!;
  else return;
  e.preventDefault();
}

function renderBanner(): void {
  const msgs: string[] = [];
  if (status.notice) {
    const min = Math.max(1, Math.ceil((status.blockedUntil - Date.now()) / 60_000));
    msgs.push(`${status.notice}; retrying in ${min} min.`);
  }
  if (own?.stalled) {
    const n = own.pending();
    msgs.push(n ? `Login expired; ${n} unsaved.` : 'Login expired.');
  }
  if (ownError) msgs.push(ownError);
  if (followed) msgs.push(`Followed ${sourceLabel(followed, viaNames())}.`);
  $('notice').textContent = msgs.join('  ');
  $('notice').hidden = !msgs.length;
  renderStatus(log, progress(status));
}

function renderHeader(): void {
  if (own) rememberOwn(own);
  $('connect-btn').hidden = !backend?.owner || connecting || (!!own && !own.stalled);
  if (own && !own.stalled && !connecting) $('login-panel').hidden = true;
  $('account').hidden = !own;
  $('signout-btn').hidden = !own;
  $('account').textContent = own?.account.email ?? '';
  renderPending();
}

function renderPending(): void {
  const btn = $('pending-btn');
  const n = own?.pending() ?? 0;
  btn.hidden = uploading || !n;
  btn.textContent = `${n} unsent`;
}

const SYNC_RENDER_MS = 1000;
let renderTimer: ReturnType<typeof setTimeout> | null = null;
let lastFoldRender = 0;

/** A new fold redraws at most once a frame, and once a second while downloads run, so a long sync never starves clicks; user actions still call render() at once. */
function renderSoon(): void {
  if (renderTimer !== null) return;
  const syncing = status.downloading > 0 || status.queued > 0;
  const wait = syncing ? Math.max(0, lastFoldRender + SYNC_RENDER_MS - Date.now()) : 0;
  renderTimer = setTimeout(() => requestAnimationFrame(() => {
    renderTimer = null;
    lastFoldRender = Date.now();
    rememberTags(kv, tagsInUse(folded));
    render();
  }), wait);
}

function render(): void {
  const page = onSettingsPage();
  $('settings-view').hidden = !page;
  $('content-wrapper').hidden = page;
  if (page) renderSettings(); else renderLinks();
  renderHeader();
  renderBanner();
  aliasUi.render();
}

async function rotate(): Promise<void> {
  const o = needOwn('publish');
  if (!o) return;
  const encrypt = $<HTMLInputElement>('share-encrypt').checked;
  $('share-status').textContent = 'Moving…';
  try {
    await o.rotate(encrypt);
    $('share-rotate-go').hidden = true;
    renderProfile();
    $('share-status').textContent = 'Moved.';
  } catch (e) {
    $('share-status').textContent = (e as Error).message;
  }
}

async function copy(input: HTMLInputElement, report: (msg: string) => void): Promise<void> {
  try {
    await navigator.clipboard.writeText(input.value);
    report('Copied.');
  } catch {
    input.select();
    report('');
  }
}

function initShare(): void {
  const status = (msg: string) => { $('share-status').textContent = msg; };
  $('my-follow-copy').addEventListener('click', () => { void copy($<HTMLInputElement>('my-follow-link'), status); });
  $('share-encrypt').addEventListener('change', () => {
    $('share-rotate-go').hidden = $<HTMLInputElement>('share-encrypt').checked === own?.encrypted;
    status('');
  });
  $('share-rotate-go').addEventListener('click', () => { void rotate(); });
}

function importRatings(o: OwnTrove): void {
  try {
    if (kv?.getItem(IMPORTED_KEY)) return;
    const voted = new Set(o.records().flatMap(r => (r.type === 'vote' && r.tag === '' ? [r.url] : [])));
    for (const { url, v } of ratingsToVotes(kv?.getItem(RATINGS_KEY) ?? null)) if (!voted.has(url)) o.vote(url, '', v);
    kv?.setItem(IMPORTED_KEY, '1');
  } catch (e) {
    console.error('ratings import:', e);
  }
}

async function connect(interactive: boolean): Promise<void> {
  const owner = backend.owner;
  if (!owner || own) return;
  const saveFailed = (e: unknown) => {
    if (own?.stalled) render();
    else say(`Save failed, retrying: ${(e as Error).message}`);
  };
  let o: OwnTrove;
  // a background login keeps the button, in case it never answers
  connecting = interactive;
  renderHeader();
  const task = log.start('login', interactive ? 'started from a click' : 'started in the background');
  try {
    o = await OwnTrove.open(owner, interactive, { ...ownOpts, onError: saveFailed, onPending: renderPending, onStep: m => task.step(m) });
  } catch (e) {
    connecting = false;
    task.fail(e);
    if (interactive) {
      const be = e as BackendError;
      const where = routed()?.provider.kind === 'nc' ? 'This Nextcloud does not allow sharing by public link.' : 'This Google account cannot share files by link.';
      say(be.code === 'sharing_refused' ? where : `Login failed: ${be.message}`);
    }
    render();
    return;
  }
  own = o;
  rememberOwn(o);
  markLogin(true);
  say('');
  task.step('moving this browser\'s follows in');
  if (await handOver(engine, local, o)) await o.flush().catch(saveFailed);
  task.step('reading the backup');
  await connectArchive(owner, o);
  follows = o;
  task.step('loading your follows');
  await engine.use(withSite(o));
  importRatings(o);
  connecting = false;
  task.done(`logged in: ${loginLine(backend, o.account.email) || o.account.email}`);
  render();
}

const routed = (): RoutedBackend | null => (backend instanceof RoutedBackend ? backend : null);

function loginStatus(msg: string): void { $('login-status').textContent = msg; }

/** The chooser, open at Nextcloud when that was the last login; a stalled trove on an app password reopens just that form, its server fixed. */
function showLogin(show: boolean): void {
  const p = routed()?.provider;
  const again = !!own && p?.kind === 'nc';
  $('login-panel').hidden = !show;
  $('login-choice').hidden = again;
  $('nc-login').hidden = p?.kind !== 'nc';
  $('nc-popup-row').hidden = again;
  const server = $<HTMLInputElement>('nc-server');
  server.readOnly = again;
  if (p?.kind === 'nc') { server.value = p.base; ncServerChanged(); }
  loginStatus('');
}

function ncServerChanged(): void {
  const input = $<HTMLInputElement>('nc-server');
  const base = ncServer(input.value);
  input.setCustomValidity('');
  $('nc-security-wrap').hidden = !base;
  $<HTMLAnchorElement>('nc-security').href = base ? `${base}/index.php/settings/user/security` : '#';
}

/** The typed server, or null with the reason shown. */
function ncBase(): string | null {
  const input = $<HTMLInputElement>('nc-server');
  const base = ncServer(input.value);
  input.setCustomValidity(base ? '' : 'Type the address of your Nextcloud, like cloud.example.com.');
  if (!base) { input.reportValidity(); loginStatus(input.validationMessage); }
  return base;
}

/** Signed in to the Nextcloud: open the trove, or send what waited when it had stalled. */
async function ncSignedIn(signing: Promise<void>): Promise<void> {
  connecting = true;
  renderHeader();
  loginStatus('Waiting for Nextcloud…');
  try {
    await signing;
  } catch (e) {
    connecting = false;
    loginStatus(`Login failed: ${(e as Error).message}`);
    renderHeader();
    return;
  }
  connecting = false;
  $('login-panel').hidden = true;
  if (own) await upload(false); else await connect(true);
}

const NO_NC = 'The demo has no Nextcloud login.';

/** The popup must open inside the click, so nothing awaits before `loginNextcloud` opens it. */
function ncPopup(): void {
  const base = ncBase();
  const r = routed();
  if (!base || connecting) return;
  if (!r) { loginStatus(NO_NC); return; }
  void ncSignedIn(loginNextcloud(r, kv, { kind: 'nc', base, mode: 'popup' }));
}

/** The password leaves the page's DOM before anything is sent. */
function ncPasted(): void {
  const pw = $<HTMLInputElement>('nc-password');
  const password = pw.value.trim();
  pw.value = '';
  const base = ncBase();
  const loginName = $<HTMLInputElement>('nc-login-name').value.trim();
  const r = routed();
  if (!base || connecting) return;
  if (!loginName || !password) { loginStatus('Type the login name and the app password.'); return; }
  if (!r) { loginStatus(NO_NC); return; }
  void ncSignedIn(loginNextcloud(r, kv, { kind: 'nc', base, mode: 'pasted' }, { loginName, password }));
}

function googleLogin(): void {
  const r = routed();
  if (r) useGoogle(r, kv);
  $('login-panel').hidden = true;
  void connect(true);
}

/** Logged out, the chooser; stalled, a popup login asks again from this click, an app password through its form. */
function loginClick(): void {
  if (connecting) return;
  const p = routed()?.provider;
  if (!own) showLogin($('login-panel').hidden);
  else if (own.stalled && p?.kind === 'nc' && p.mode === 'pasted') showLogin(true);
  else void upload(false);
}

/** Stalled, the sign-in popup comes first, inside the click; then what waited goes out, and with `consolidate` each space compacts to one snapshot. */
async function upload(consolidate: boolean): Promise<void> {
  const o = own;
  if (!o || !backend.owner || uploading) return;
  const stalled = o.stalled;
  uploading = true;
  renderPending();
  const task = log.start('upload', stalled ? 'logging in again' : `sending ${o.pending()} changes`);
  try {
    if (stalled) {
      await backend.owner.reconnect();
      task.step(`sending ${o.pending()} changes`);
    }
    await o.flush();
    if (consolidate) {
      task.step('compacting');
      await o.compact();
    }
    say('');
    task.done();
  } catch (e) {
    task.fail(e);
    say(`${stalled ? 'Login failed' : 'Upload failed'}: ${(e as Error).message}`);
  }
  uploading = false;
  render();
  refreshOwn();
}

/** Pending writes go out first, or are discarded only once confirmed; then the account, its cache and queue, and the page state go. */
async function signOut(): Promise<void> {
  const o = own;
  if (!o) return;
  try {
    await o.flush();
  } catch (e) {
    const n = o.pending();
    const why = `${n} unsaved: ${(e as Error).message}`;
    if (!confirm(`${why}\n\nLog out and discard?`)) {
      say(why);
      return;
    }
  }
  engine.stop();
  backend.signOut?.();
  forgetAccount(kv);
  markLogin(false);
  channel?.postMessage(SIGNED_OUT);
  await deleteStore(fake ? FAKE_DB : undefined).catch(e => console.error('cache delete:', e));
  await deleteStore(queueDb(fake)).catch(e => console.error('queue delete:', e));
  location.href = href('');
}

/** The browser's extension install link and its label, if it has one; other browsers get the bookmarklet. */
function extensionLink(): [string, string] {
  const ua = navigator.userAgent;
  if (/Firefox\//.test(ua)) return [FIREFOX_EXTENSION, 'install Firefox extension'];
  if (/Chrome\//.test(ua)) return [CHROME_EXTENSION, 'install Chrome extension'];
  return ['', ''];
}

function bookmarkletHref(): string {
  const submit = `${location.origin}/_submit${fake ? '?backend=fake' : ''}`;
  return `javascript:void((function(){var __TROVE_SUBMIT__=${JSON.stringify(submit)},__TROVE_URL__=location.href,__TROVE_TITLE__=document.title,__TROVE_SEL__=(window.getSelection()||"").toString();${bookmarkletCode}})())`;
}

/** Own state changes on other devices (follows, a rotation) only show up on a re-read; stalled, it waits for Reconnect. */
function refreshOwn(): void {
  if (own?.stalled) return;
  own?.refresh().catch(e => {
    if (own?.stalled) render();
    else console.error('refresh:', e);
  });
}

/** Another tab signed out: this tab's last writes go out while the token still works, then a reload starts it signed out. */
async function signedOutElsewhere(): Promise<void> {
  const o = own;
  if (!o) return;
  own = null;
  engine.stop();
  if (o.pending()) await o.flush().catch(e => console.error('flush:', e));
  location.reload();
}

function initChannel(): void {
  if (typeof BroadcastChannel === 'undefined') return;
  channel = new BroadcastChannel(CHANNEL);
  channel.onmessage = e => {
    if (fake && kv) reloadDemo(backend as FakeBackend, kv);
    if (e.data === SIGNED_OUT) void signedOutElsewhere();
    else refreshOwn();
  };
}

/** A `#follow=` link opened in the app follows at once; logged out, the follow moves into the own trove at login. */
function takeFollowFragment(): void {
  if (!location.hash.includes('follow=')) return;
  const raw = location.hash;
  history.replaceState(null, '', href(`/${SETTINGS_PATH}`));
  const msg = followRaw(raw);
  if (msg) say(msg); else renderBanner();
}

function resetDemo(): void {
  try { kv?.setItem(DEMO_STORAGE_KEY, 'null'); kv?.setItem(IMPORTED_KEY, ''); kv?.setItem(FOLLOWS_KEY, '[]'); kv?.setItem(NAMES_KEY, '{}'); } catch { /* ignore */ }
  indexedDB.deleteDatabase(FAKE_DB);
  indexedDB.deleteDatabase(queueDb(true));
  location.href = href('');
}

function wire(): void {
  applySiteName();
  aliasUi = initAliasPanel({ folded: () => folded, own: () => own, follows: () => follows, tagNames: () => names, onSettings: onSettingsPage });
  setTagHost({
    menuExtras: tag => aliasUi.menuItem(tag),
    pageTags: filters,
    navigateTo,
    ratings: () => ({}),
    descriptions: () => ({}),
    tagNames: () => names,
    canEdit: () => false,
    user: () => '',
    submit: fields => {
      const o = needOwn('tag links');
      if (!o || fields.action !== 'add_tag') return;
      const title = shown.find(l => l.url === fields.url)?.copyTitle;
      for (const t of fields.tags.split(' ').filter(Boolean)) o.vote(fields.url, t, 1, title);
    },
  });
  initTagMenu();
  initSidebarTagMenu();
  $('links').addEventListener('click', onLinksClick);
  $('links').addEventListener('error', e => {
    if (e.target instanceof HTMLImageElement) e.target.closest('.card-thumb')?.remove();
  }, true);
  $('link-count').addEventListener('click', e => {
    if (!(e.target as HTMLElement).closest('[data-act="hidden"]')) return;
    e.preventDefault();
    showingHidden = !showingHidden;
    render();
  });
  document.addEventListener('click', e => {
    const a = (e.target as HTMLElement).closest<HTMLAnchorElement>('a[data-nav]');
    const m = e as MouseEvent;
    if (!a || m.button !== 0 || m.metaKey || m.ctrlKey) return;
    e.preventDefault();
    navigateTo(a.dataset.nav!);
  });
  window.addEventListener('popstate', () => { showingHidden = false; render(); });
  document.addEventListener('visibilitychange', () => { if (document.visibilityState !== 'hidden') refreshOwn(); });
  window.addEventListener('pagehide', () => own?.beacon());
  setInterval(refreshOwn, ROTATION_CHECK_MS);
  $('search-input').addEventListener('input', render);
  for (const id of ['owner-select', 'sort-select', 'time-filter-select']) $(id).addEventListener('change', render);
  restoreFilters();
  $('name-form').addEventListener('submit', e => { e.preventDefault(); saveName(); });
  $('follow-form').addEventListener('submit', e => { e.preventDefault(); followInput($<HTMLInputElement>('follow-input').value); });
  $('settings-view').addEventListener('click', onSettingsClick);
  $('site-follow').addEventListener('click', () => followInput(`${location.origin}/trove.jsonl`));
  $('site-vocab').addEventListener('click', () => followInput(formatFollow({ kind: 'url', url: `${appBase()}${VOCAB_PATH}`, vocab: true }, '')));
  $('demo-follows').innerHTML = `Demo sources: ${DEMO_FOLLOWS.map(f => {
    const t = parseFollow(f)!;
    return `<a href="#" data-act="demo" data-link="${esc(formatFollow(t, appBase()))}">${esc(sourceLabel(sourceId(t)))}</a>`;
  }).join(' ')}`;
  const onClick = (id: string, fn: () => void) => $(id).addEventListener('click', e => { e.preventDefault(); fn(); });
  onClick('connect-btn', loginClick);
  onClick('login-google', googleLogin);
  onClick('login-nc', () => { $('nc-login').hidden = false; $('nc-server').focus(); });
  onClick('nc-popup', ncPopup);
  $('nc-server').addEventListener('input', ncServerChanged);
  $('nc-pasted').addEventListener('submit', e => { e.preventDefault(); ncPasted(); });
  onClick('signout-btn', () => { void signOut(); });
  onClick('pending-btn', () => { void upload(true); });
  $<HTMLAnchorElement>('bookmarklet').href = bookmarkletHref();
  const [ext, label] = extensionLink();
  if (ext) Object.assign($<HTMLAnchorElement>('get-extension'), { href: ext, textContent: label });
  $('get-extension').hidden = !ext;
  $('get-bookmarklet').hidden = !!ext;
  onClick('bookmarklet', () => {});
  $('demo-reset').hidden = !fake;
  $('demo-reset').addEventListener('click', e => { e.preventDefault(); resetDemo(); });
  initShare();
}

/** A pinned subdomain's header: only the way home. */
function wirePinned(home: string): void {
  document.body.classList.add('pinned');
  const a = Object.assign(document.createElement('a'), { id: 'home-link', href: home, textContent: new URL(home).hostname });
  $('auth-container').append(a);
}

async function main(): Promise<void> {
  wire();
  initStatusUi(log, () => renderStatus(log, progress(status)), id => sourceLabel(id, viaNames()));
  if (pinned) wirePinned(pinned.home);
  const google = rememberedUser(kv);
  backend = pinnedFetch ? new PlainUrlBackend(pinnedFetch)
    : await createBackend(location.search, { ...google, onStep: m => (log.active() ? log.active()!.step(m) : log.note(`google: ${m}`)) }, kv);
  if (backend.owner) backend.warm?.();
  const store = await idbStore(fake ? FAKE_DB : undefined).catch(() => memoryStore());
  ownOpts = {
    storage: kv,
    queue: await idbQueue(queueDb(fake)).catch(() => undefined),
    idleMs: fake ? Number(new URLSearchParams(location.search).get('idle')) || undefined : undefined,
  };
  engine = new SyncEngine({ backend, cache: new Cache(store) });
  initArchive({ engine, own: () => own, render, log });
  engine.subscribe(e => {
    if (e.type === 'fold') {
      folded = e.folded;
      renderSoon();
      return;
    }
    status = e.status;
    logSync(log, status);
    if (onSettingsPage()) renderSettings();
    renderBanner();
  });
  if (pinned) {
    await engine.use({ follows: () => [{ target: pinned.target }], subscribe: () => () => {} });
    await engine.start();
    void engine.checkNow(sourceId(pinned.target)).catch(() => {});
    render();
    return;
  }
  // start with no list, so the cache loads whole; then a remembered login keeps every cached source
  // until it opens (dropping them would mean downloading them all again after it)
  await engine.start();
  const resume = !!(fake || google.user || routed()?.ncOwner);
  resuming = resume;
  const cached = engine.dump().map(d => d.target);
  await engine.use(resume ? keepCached(loggedOut, cached) : loggedOut);
  // the site linkset changes with each deploy: list it on every load, not on the hourly schedule
  if (!fake) void engine.checkNow(sourceId(siteLinks)).catch(() => {});
  initChannel();
  window.addEventListener('storage', e => { if (e.key === BUDGET_KEY) engine.resume(); });
  (window as unknown as { troveNet: unknown }).troveNet = fake ? { backend, engine, own: () => own, backup: backupNow } : undefined;
  if (resume) {
    await connect(false);
    resuming = false;
    // the login failed: show the own folder read-only after all
    if (!own) await engine.use(keepCached(loggedOut, cached));
  }
  takeFollowFragment();
  render();
}

void main();
