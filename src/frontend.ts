import bookmarkletCode from '../_build/bookmarklet-code.txt';
import { getCredentials, clearCredentials, isSignedIn, showSignIn, handleSignIn, togglePasswordVisibility, initSignInForm } from './auth';
import { renderTag, renderTagSidebar, initTagMenu, initSidebarTagMenu, handleAddTagClick, isUserTag, userTagUsername, setTagHost } from './tags';
import { initAutocomplete } from './autocomplete';
import { Link, LinkSource, jsonlSource } from './links';
import { tagFiltersFromPath, matchesTagFilters, filterLinksByTime, searchLinks, splitByRating, sortLinks } from './filter';
import { esc, isThumbnailUrl, renderThumbnail, renderCards } from './render';

interface PageConfig {
  title: string;
  heading: string;
  filter: (link: Link) => boolean;
  pageTags: string[];
  tagFilters: string[];
  truncate: boolean;
  splitHidden: boolean;
}

export const getTagFilters = (): string[] => tagFiltersFromPath(window.location.pathname);

// Ratings stored in localStorage: { url: number }
const RATINGS_KEY = 'trove_ratings';
export const getRatings = (): Record<string, number> => {
  try { return JSON.parse(localStorage.getItem(RATINGS_KEY) || '{}'); } catch { return {}; }
};
const getRating = (url: string): number => getRatings()[url] || 0;
const setRating = (url: string, n: number): void => {
  const ratings = getRatings();
  if (n === 0) { delete ratings[url]; } else { ratings[url] = n; }
  localStorage.setItem(RATINGS_KEY, JSON.stringify(ratings));
};

// Tag descriptions loaded from tags.jsonl
let tagDescriptions: Record<string, string> = {};
export const getTagDescriptions = (): Record<string, string> => tagDescriptions;

// All known tag names (from tags.jsonl)
let allTagNames: string[] = [];
export const getAllTagNames = (): string[] => allTagNames;

// Store all loaded links for client-side filtering
let allLinks: Link[] = [];
// Store current filtered links for re-sorting
let currentLinks: Link[] = [];
// Store current page tags to exclude from display
let currentPageTags: string[] = [];
export const getCurrentPageTags = (): string[] => currentPageTags;
// Track hidden count for current filter
let currentHiddenCount = 0;
// Whether current page truncates display
let currentTruncate = false;
// Whether we're showing hidden links
let showingHidden = false;

function renderLinks(links: Link[]): void {
  document.getElementById('links')!.innerHTML = renderCards(links, getRatings(), isSignedIn());
}

// Render currentLinks with the selected sort, truncation, and count
function applySort(): void {
  const sortBy = (document.getElementById('sort-select') as HTMLSelectElement).value;
  const sorted = sortLinks(currentLinks, sortBy);
  renderLinks(currentTruncate ? sorted.slice(0, 100) : sorted);
  updateLinkCountDisplay();
}

// Resolve page config from current route: title, heading, filter, pageTags
function getPageConfig(): PageConfig {
  const tagFilters = getTagFilters();
  const includeTags = tagFilters.filter(t => !t.startsWith('-'));

  if (includeTags.includes('_favs')) {
    const ratings = getRatings();
    return {
      title: '_favs - trove',
      heading: '<a href="/" data-nav>trove</a> <span class="breadcrumb-sep">/</span> _favs',
      filter: link => (ratings[link.url] || 0) > 0,
      pageTags: [],
      tagFilters,
      truncate: false,
      splitHidden: false,
    };
  }

  if (includeTags.includes('_peeves')) {
    const ratings = getRatings();
    return {
      title: '_peeves - trove',
      heading: '<a href="/" data-nav>trove</a> <span class="breadcrumb-sep">/</span> _peeves',
      filter: link => (ratings[link.url] || 0) < 0,
      pageTags: [],
      tagFilters,
      truncate: false,
      splitHidden: false,
    };
  }

  const tagFilter = (link: Link): boolean => matchesTagFilters(link, tagFilters);

  if (tagFilters.length > 0) {
    const crumbs = [`<a href="/" data-nav>trove</a>`];
    tagFilters.forEach(t => {
      crumbs.push(`<a href="/${esc(t)}" data-nav>${esc(t)}</a>`);
    });
    return {
      title: tagFilters.join('/') + ' - trove',
      heading: crumbs.join(' <span class="breadcrumb-sep">/</span> '),
      filter: tagFilter,
      pageTags: tagFilters,
      tagFilters,
      truncate: false,
      splitHidden: true,
    };
  }

  return {
    title: 'trove',
    heading: '<a href="/" data-nav>trove</a>',
    filter: tagFilter,
    pageTags: tagFilters,
    tagFilters,
    truncate: true,
    splitHidden: true,
  };
}

// Filter allLinks by current URL and render
export function filterAndRender(): void {
  const container = document.getElementById('links')!;
  const sortControls = document.getElementById('sort-controls')!;
  const timeFilterControls = document.getElementById('time-filter-controls')!;
  const page = getPageConfig();

  // Update heading
  const h1 = document.querySelector('h1')!;
  h1.innerHTML = page.heading;
  document.title = page.title;

  // Apply time filter once for all pages
  timeFilterControls.style.display = 'block';
  const timePeriod = (document.getElementById('time-filter-select') as HTMLSelectElement).value;
  const filteredLinks = filterLinksByTime(allLinks, timePeriod);

  const searchInput = document.getElementById('search-input') as HTMLInputElement | null;
  const tagMatchedLinks = searchLinks(filteredLinks, searchInput?.value || '').filter(page.filter);

  let links: Link[];
  if (page.splitHidden) {
    const { visible, hidden } = splitByRating(tagMatchedLinks, getRatings());
    currentHiddenCount = hidden.length;
    links = showingHidden ? hidden : visible;
  } else {
    // _favs/_peeves already filter by rating; no visible/hidden split
    currentHiddenCount = 0;
    links = tagMatchedLinks;
  }

  currentLinks = links;
  currentPageTags = page.pageTags;
  currentTruncate = page.truncate;

  if (links.length === 0) {
    sortControls.style.display = 'none';
    renderTagSidebar([], []);
    updateLinkCountDisplay();
    container.innerHTML = `<div class="empty">${showingHidden ? 'No hidden links.' : 'No links found.'}</div>`;
    return;
  }

  sortControls.style.display = 'block';
  applySort();
  renderTagSidebar(links, page.pageTags);
}

function handleRateUp(event: Event, url: string, btn: HTMLElement): void {
  event.preventDefault();
  event.stopPropagation();
  const newRating = getRating(url) + 1;
  setRating(url, newRating);
  const ratingEl = btn.closest('.card-rating')!;
  const valueEl = ratingEl.querySelector('.rating-value')!;
  valueEl.textContent = String(newRating);
  valueEl.className = 'rating-value ' + (newRating > 0 ? 'positive' : newRating < 0 ? 'negative' : 'zero');
}

function handleRateDown(event: Event, url: string, btn: HTMLElement): void {
  event.preventDefault();
  event.stopPropagation();
  const oldRating = getRating(url);
  const newRating = oldRating - 1;
  setRating(url, newRating);
  // If rating just went negative, hide the card (unless showing hidden)
  if (oldRating >= 0 && newRating < 0 && !showingHidden) {
    btn.closest('.link-anchor')!.remove();
    currentLinks = currentLinks.filter(l => l.url !== url);
    currentHiddenCount++;
    updateLinkCountDisplay();
    return;
  }
  const ratingEl = btn.closest('.card-rating')!;
  const valueEl = ratingEl.querySelector('.rating-value')!;
  valueEl.textContent = String(newRating);
  valueEl.className = 'rating-value ' + (newRating > 0 ? 'positive' : newRating < 0 ? 'negative' : 'zero');
}

function toggleShowHidden(): void {
  showingHidden = !showingHidden;
  filterAndRender();
}

function updateLinkCountDisplay(): void {
  const count = currentLinks.length;
  let suffix: string;
  if (showingHidden) {
    suffix = ` (<a href="#" onclick="toggleShowHidden(); return false;">show visible</a>)`;
  } else if (currentHiddenCount > 0) {
    suffix = ` (<a href="#" onclick="toggleShowHidden(); return false;">${currentHiddenCount} hidden</a>)`;
  } else {
    suffix = '';
  }
  const truncated = currentTruncate && count > 100;
  const displayCount = truncated ? 100 : count;
  const truncSuffix = truncated ? ` of ${count}` : '';
  document.getElementById('link-count')!.innerHTML = `${displayCount}${truncSuffix} link${count === 1 ? '' : 's'}${suffix}`;
}

function handleDeleteClick(event: Event, url: string, btn: HTMLElement): void {
  event.preventDefault();
  event.stopPropagation();
  submitToBackend({ action: 'vote_delete', url });
  const anchor = btn.closest('.link-anchor') as HTMLElement;
  anchor.remove();
  currentLinks = currentLinks.filter(l => l.url !== url);
  updateLinkCountDisplay();
}

function handleEditCardClick(event: Event, btn: HTMLElement): void {
  event.preventDefault();
  event.stopPropagation();

  const linkEl = btn.closest('.link') as HTMLElement;
  const url = linkEl.dataset.url!;
  const oldTitle = linkEl.dataset.title || '';
  const oldTags = linkEl.dataset.tags || '';
  const oldThumbnail = linkEl.dataset.thumbnail || '';

  // Prevent link navigation while editing
  const anchor = linkEl.closest('.link-anchor') as HTMLAnchorElement;
  const blockClick = (ev: Event) => { ev.preventDefault(); };
  anchor.addEventListener('click', blockClick);
  linkEl.classList.add('editing');

  // Replace title with input
  const titleRow = linkEl.querySelector('.title-row') as HTMLElement;
  const titleRowHTML = titleRow.innerHTML;
  titleRow.innerHTML = `<input class="edit-title-input" value="${esc(oldTitle)}">`;
  const titleInput = titleRow.querySelector('.edit-title-input') as HTMLInputElement;

  // Replace tags + add-btn with tags input
  const cardBottom = linkEl.querySelector('.card-bottom') as HTMLElement;
  const cardBottomHTML = cardBottom.innerHTML;
  cardBottom.style.position = 'relative';
  cardBottom.innerHTML = `<input class="edit-tags-input" value="${esc(oldTags)}" placeholder="space-separated tags"><div class="tag-autocomplete-dropdown"></div>`;
  const tagsInput = cardBottom.querySelector('.edit-tags-input') as HTMLInputElement;
  const tagsDropdown = cardBottom.querySelector('.tag-autocomplete-dropdown') as HTMLElement;

  const cardLeft = linkEl.querySelector('.card-left') as HTMLElement;
  const thumbnailInput = document.createElement('input');
  thumbnailInput.className = 'edit-thumbnail-input';
  thumbnailInput.type = 'url';
  thumbnailInput.placeholder = 'Thumbnail image URL (blank to clear)';
  thumbnailInput.setAttribute('aria-label', 'Thumbnail image URL');
  thumbnailInput.value = oldThumbnail;
  cardLeft.append(thumbnailInput);
  const actionsCol = document.createElement('div');
  actionsCol.className = 'edit-card-actions';
  actionsCol.innerHTML = `<button class="vote-delete-btn" title="Vote for deletion">🗑️</button><button class="edit-save-btn">Save</button><button class="edit-cancel-btn">Cancel</button>`;
  cardLeft.insertAdjacentElement('afterend', actionsCol);

  const cancel = () => {
    titleRow.innerHTML = titleRowHTML;
    cardBottom.innerHTML = cardBottomHTML;
    cardBottom.style.position = '';
    actionsCol.remove();
    thumbnailInput.remove();
    linkEl.classList.remove('editing');
    anchor.removeEventListener('click', blockClick);
  };

  const save = () => {
    const newTitle = titleInput.value.trim();
    const newTags = tagsInput.value.trim().split(/\s+/).filter(t => t).join(' ');
    const newThumbnail = thumbnailInput.value.trim();
    thumbnailInput.setCustomValidity('');
    if (newThumbnail && !isThumbnailUrl(newThumbnail)) {
      thumbnailInput.setCustomValidity('Use an HTTP(S) image URL without credentials.');
    }
    if (!thumbnailInput.reportValidity()) return;

    if (newThumbnail !== oldThumbnail) {
      submitToBackend({ action: 'set_thumbnail', url, thumbnail: newThumbnail });
      linkEl.dataset.thumbnail = newThumbnail;
      for (const link of currentLinks) {
        if (link.url === url) link.thumbnail = newThumbnail;
      }
      linkEl.querySelector('.card-thumb')?.remove();
      cardLeft.insertAdjacentHTML('afterend', renderThumbnail({ url, added: '', title: newTitle, thumbnail: newThumbnail }));
    }

    if (newTitle && newTitle !== oldTitle) {
      linkEl.dataset.title = newTitle;
      submitToBackend({ action: 'set_title', url, title: newTitle });
    }

    const oldTagSet = new Set(oldTags.split(/\s+/).filter(t => t));
    const newTagSet = new Set(newTags.split(/\s+/).filter(t => t));
    const creds2 = getCredentials();
    const currentUser2 = creds2?.username || '';
    const addedTags = [...newTagSet].filter(t => !oldTagSet.has(t) && (!isUserTag(t) || userTagUsername(t) === currentUser2));
    const removedTags = [...oldTagSet].filter(t => !newTagSet.has(t));
    if (addedTags.length > 0) {
      submitToBackend({ action: 'add_tag', url, tags: addedTags.join(' ') });
    }
    for (const tag of removedTags) {
      submitToBackend({ action: 'remove_tag', url, tags: tag });
    }

    linkEl.dataset.tags = newTags;
    cancel();

    // Update restored DOM with new values
    const titleEl = linkEl.querySelector('.title') as HTMLElement | null;
    if (titleEl && newTitle) titleEl.textContent = newTitle;
    const tagsEl = linkEl.querySelector('.tags') as HTMLElement | null;
    if (tagsEl) {
      const displayTags = newTags.split(/\s+/).filter(t => t).sort();
      tagsEl.innerHTML = displayTags.map(t => renderTag(t)).join(' ');
    }
  };

  actionsCol.querySelector('.edit-cancel-btn')!.addEventListener('click', (e) => { e.preventDefault(); e.stopPropagation(); cancel(); });
  actionsCol.querySelector('.edit-save-btn')!.addEventListener('click', (e) => { e.preventDefault(); e.stopPropagation(); save(); });
  actionsCol.querySelector('.vote-delete-btn')!.addEventListener('click', (e) => { handleDeleteClick(e, url, actionsCol); });

  // editKeys before initAutocomplete: open dropdown owns Enter/Escape
  const editKeys = (e: KeyboardEvent) => {
    if (tagsDropdown.classList.contains('open')) return;
    if (e.key === 'Enter') { e.preventDefault(); save(); }
    else if (e.key === 'Escape') { e.preventDefault(); cancel(); }
  };
  titleInput.addEventListener('keydown', editKeys);
  tagsInput.addEventListener('keydown', editKeys);
  thumbnailInput.addEventListener('keydown', editKeys);
  initAutocomplete(tagsInput, tagsDropdown, () => getAllTagNames());

  titleInput.focus();
}

export async function submitToBackend(fields: Record<string, string>): Promise<void> {
  const creds = getCredentials();
  if (!creds) { showSignIn(true); return; }
  try {
    await fetch('/.netlify/functions/submit', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...fields, username: creds.username, password: creds.password }),
    });
  } catch (e) {
    console.error('Failed to submit:', e);
  }
}

async function loadLinks(source: LinkSource): Promise<void> {
  const container = document.getElementById('links')!;

  try {
    allLinks = await source();
    filterAndRender();
  } catch (err) {
    container.innerHTML = '<div class="empty">Failed to load links.</div>';
    console.error(err);
  }
}

function signOut(): void {
  clearCredentials();
  document.getElementById('auth-signout')!.style.display = 'none';
  document.getElementById('auth-btn')!.style.display = '';
  updateBookmarkletHref();

  if (currentLinks.length > 0) {
    applySort();
  }
}

function onAuthSuccess(): void {
  document.getElementById('auth-signout')!.style.display = '';
  document.getElementById('auth-btn')!.style.display = 'none';
  updateBookmarkletHref();

  if (currentLinks.length > 0) {
    applySort();
  }
}

// Navigate to a path without a page reload; hidden view resets on navigation
export function navigateTo(path: string): void {
  showingHidden = false;
  history.pushState(null, '', path);
  filterAndRender();
}

// Handle browser back/forward navigation
window.addEventListener('popstate', () => {
  showingHidden = false;
  if (allLinks.length > 0) {
    filterAndRender();
  }
});

// Set bookmarklet link href with current origin
function updateBookmarkletHref(): void {
  const link = document.getElementById('bookmarklet') as HTMLAnchorElement | null;
  if (!link) return;
  const origin = location.origin;
  const creds = getCredentials();
  const userVar = creds ? JSON.stringify(creds.username) : '""';
  const passVar = creds ? JSON.stringify(creds.password) : '""';
  link.href = `javascript:void((function(){var __TROVE_ORIGIN__=${JSON.stringify(origin)},__TROVE_URL__=location.href,__TROVE_TITLE__=document.title,__TROVE_SEL__=(window.getSelection()||"").toString(),__TROVE_USER__=${userVar},__TROVE_PASS__=${passVar};${bookmarkletCode}})())`;
}

// Check for existing credentials on page load
function initAuth(): void {
  if (isSignedIn()) {
    onAuthSuccess();
  }
}

// Handle breadcrumb navigation without page reload
function initBreadcrumbNav(): void {
  document.querySelector('h1')!.addEventListener('click', (e) => {
    const link = (e.target as HTMLElement).closest('a[data-nav]') as HTMLAnchorElement | null;
    if (link) {
      e.preventDefault();
      navigateTo(link.getAttribute('href')!);
    }
  });
}

// Expose functions to global scope for onclick handlers in HTML
declare const window: Window & {
  handleRateUp: typeof handleRateUp;
  handleRateDown: typeof handleRateDown;
  toggleShowHidden: typeof toggleShowHidden;
  handleDeleteClick: typeof handleDeleteClick;
  handleEditCardClick: typeof handleEditCardClick;
  handleAddTagClick: typeof handleAddTagClick;
  showSignIn: typeof showSignIn;
  handleSignIn: () => void;
  signOut: typeof signOut;
  togglePasswordVisibility: typeof togglePasswordVisibility;
  applySort: typeof applySort;
  filterAndRender: typeof filterAndRender;
};

(window as any).handleRateUp = handleRateUp;
(window as any).handleRateDown = handleRateDown;
(window as any).toggleShowHidden = toggleShowHidden;
(window as any).handleDeleteClick = handleDeleteClick;
(window as any).handleEditCardClick = handleEditCardClick;
(window as any).handleAddTagClick = handleAddTagClick;
(window as any).showSignIn = showSignIn;
(window as any).handleSignIn = () => handleSignIn(onAuthSuccess);
(window as any).signOut = signOut;
(window as any).togglePasswordVisibility = togglePasswordVisibility;
(window as any).applySort = applySort;
(window as any).filterAndRender = filterAndRender;

// Load tag descriptions from tags.jsonl
async function loadTagDescriptions(): Promise<void> {
  try {
    const resp = await fetch('/tags.jsonl');
    if (!resp.ok) return;
    const text = await resp.text();
    const names: string[] = [];
    text.trim().split('\n').filter(l => l).forEach(line => {
      const obj = JSON.parse(line);
      names.push(obj.tag);
      if (obj.description) tagDescriptions[obj.tag] = obj.description;
    });
    allTagNames = names;
  } catch {}
}

setTagHost({
  pageTags: getCurrentPageTags,
  navigateTo,
  ratings: getRatings,
  descriptions: getTagDescriptions,
  tagNames: getAllTagNames,
  canEdit: isSignedIn,
  user: () => getCredentials()?.username || '',
  submit: fields => { void submitToBackend(fields); },
});

// Initialize on page load
updateBookmarkletHref();
initAuth();
initSignInForm(() => handleSignIn(onAuthSuccess));
if (document.getElementById('links')) {
  initBreadcrumbNav();
  initTagMenu();
  initSidebarTagMenu();
  loadTagDescriptions();
  loadLinks(jsonlSource('/trove.jsonl'));
}
