// Pure link filtering and sorting

import { Link, parseTags } from './links';

// Path segments to tag filters: /foo/-bar → ['foo', '-bar']; '-' marks an exclusion
export function tagFiltersFromPath(pathname: string): string[] {
  return pathname
    .split('/')
    .filter(segment => segment.length > 0 && segment !== 'index.html')
    .map(segment => { try { return decodeURIComponent(segment); } catch { return segment; } });
}

export function matchesTagFilters(link: Link, tagFilters: string[]): boolean {
  const linkTags = parseTags(link.tags);
  return tagFilters.every(f => f.startsWith('-') ? !linkTags.includes(f.slice(1)) : linkTags.includes(f));
}

export function filterLinksByTime<L extends Link>(links: L[], period: string): L[] {
  if (period === 'all') return links;

  const now = new Date();
  const cutoff = new Date();

  switch (period) {
    case 'day':
      cutoff.setDate(now.getDate() - 1);
      break;
    case 'week':
      cutoff.setDate(now.getDate() - 7);
      break;
    case 'month':
      cutoff.setMonth(now.getMonth() - 1);
      break;
    case 'year':
      cutoff.setFullYear(now.getFullYear() - 1);
      break;
    default:
      return links;
  }

  return links.filter(link => {
    if (!link.added) return false;
    const added = new Date(link.added);
    return added >= cutoff;
  });
}

// Case-insensitive substring match on title, tags, and notes
export function searchLinks<L extends Link>(links: L[], query: string): L[] {
  const q = query.trim().toLowerCase();
  if (!q) return links;
  return links.filter(link =>
    [link.title, link.tags, link.notes].some(field => (field || '').toLowerCase().includes(q)));
}

export function splitByRating<L extends Link>(links: L[], ratings: Record<string, number>): { visible: L[]; hidden: L[] } {
  const rating = (link: L) => ratings[link.url] || 0;
  return { visible: links.filter(l => rating(l) >= 0), hidden: links.filter(l => rating(l) < 0) };
}

export function sortLinks<L extends Link>(links: L[], sortBy: string): L[] {
  const sorted = [...links];
  switch (sortBy) {
    case 'oldest':
      sorted.sort((a, b) => (a.added || '').localeCompare(b.added || ''));
      break;
    case 'alpha':
      sorted.sort((a, b) => (a.title || a.url).toLowerCase().localeCompare((b.title || b.url).toLowerCase()));
      break;
    case 'fewest-tags':
      sorted.sort((a, b) => parseTags(a.tags).length - parseTags(b.tags).length);
      break;
    case 'random':
      for (let i = sorted.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [sorted[i], sorted[j]] = [sorted[j], sorted[i]];
      }
      break;
    case 'newest':
    default:
      sorted.sort((a, b) => (b.added || '').localeCompare(a.added || ''));
      break;
  }
  return sorted;
}
