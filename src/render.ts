// Link card rendering: links and ratings in, HTML out

import { Link, parseTags } from './links';
import { renderTag, isUserTag } from './tags';

export const esc = (s: string): string =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

// Progressive detail by recency: "2025", "2026-01", "2026-02-01", "today 14:30"
export const formatDate = (iso: string): string => {
  const d = new Date(iso);
  const now = new Date();
  const pad = (n: number) => String(n).padStart(2, '0');

  if (d.getFullYear() !== now.getFullYear()) {
    return `${d.getFullYear()}`;
  }
  if (d.getMonth() !== now.getMonth()) {
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}`;
  }
  if (d.getDate() !== now.getDate()) {
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  }
  return `today ${pad(d.getHours())}:${pad(d.getMinutes())}`;
};

// "M:SS" or "H:MM:SS" to "45s", "3m", "1h45m"
export const formatDuration = (dur: string | undefined): string => {
  if (!dur) return '';
  const parts = dur.split(':').map(Number);
  let secs: number, mins: number, hrs: number;
  if (parts.length === 3) { [hrs, mins, secs] = parts; }
  else if (parts.length === 2) { [mins, secs] = parts; hrs = 0; }
  else return dur;
  const total = hrs * 3600 + mins * 60 + secs;
  if (total < 60) return `${total}s`;
  if (total < 3600) return `${Math.floor(total / 60)}m`;
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  return m > 0 ? `${h}h${m}m` : `${h}h`;
};

export function isThumbnailUrl(src: string): boolean {
  try {
    const url = new URL(src);
    return /^https?:$/.test(url.protocol) && !url.username && !url.password;
  } catch {
    return false;
  }
}

export function renderThumbnail(link: Link): string {
  const src = link.thumbnail || (/\.(jpe?g|png|gif|webp)([?#].*)?$/i.test(link.url) ? link.url : '');
  if (!isThumbnailUrl(src)) return '';
  return `<div class="card-thumb"><img src="${esc(src)}" alt="${esc(link.title || '')}" loading="lazy" referrerpolicy="no-referrer" onerror="this.parentElement.remove()"></div>`;
}

export function renderCards(links: Link[], ratings: Record<string, number>, signedIn: boolean): string {
  return links.map(link => {
    const allTags = parseTags(link.tags);
    const userTags = allTags.filter(t => isUserTag(t)).sort();
    const regularTags = allTags.filter(t => !isUserTag(t)).sort();
    const tags = [...userTags, ...regularTags];
    let domain = link.url;
    try { domain = new URL(link.url).hostname.replace(/^www\./, ''); } catch {}
    const escapedUrl = esc(link.url.replace(/\\/g, '\\\\').replace(/'/g, "\\'"));
    const rating = ratings[link.url] || 0;
    const ratingClass = rating > 0 ? 'positive' : rating < 0 ? 'negative' : 'zero';
    const metaParts = [domain];
    if (link.added) metaParts.push(formatDate(link.added));
    if (link.duration) metaParts.push(formatDuration(link.duration));
    if (link.channel) metaParts.push(link.channel);
    return `
    <a class="link-anchor" href="${esc(link.url)}" target="_blank" rel="noopener" draggable="false">
      <div class="link"
           data-url="${esc(link.url)}"
           data-added="${esc(link.added || '')}"
           data-thumbnail="${esc(link.thumbnail || '')}"
           ${link.title ? `data-title="${esc(link.title)}"` : ''}
           ${tags.length ? `data-tags="${esc(tags.join(' '))}"` : ''}>
        <div class="card-body">
          <div class="card-rating">
            <span class="rate-up" onclick="handleRateUp(event, '${escapedUrl}', this)" title="Love">❤️</span>
            <span class="rating-value ${ratingClass}">${rating}</span>
            <span class="rate-down" onclick="handleRateDown(event, '${escapedUrl}', this)" title="Bury">♠️</span>
          </div>
          <div class="card-left">
            <div class="title-row">
              <span class="title">${esc(link.title || link.url)}</span>
            </div>
            <span class="meta-line">${esc(metaParts.join(' · '))}</span>
            ${link.notes ? `<div class="notes">${esc(link.notes)}</div>` : ''}
            <div class="card-bottom"><span class="tags">${tags.map(t => renderTag(t)).join(' ')}</span><button class="add-tag-btn" onclick="handleAddTagClick(event, this)">+</button></div>
          </div>
          ${renderThumbnail(link)}
          ${signedIn ? `<div class="card-actions"><span class="card-edit-btn" onclick="handleEditCardClick(event, this)">✏️</span><span class="card-delete-btn" onclick="handleDeleteClick(event, '${escapedUrl}', this)">🗑️</span></div>` : ''}
        </div>
      </div>
    </a>`;
  }).join('');
}
