import { parseTags } from '../links';
import { esc, formatDate, isThumbnailUrl } from '../render';
import { isUserTag, renderTag } from '../tags';
import type { Vote } from './core/records';
import type { Gone, NetLink } from './model';

export interface CardOptions {
  /** the owner's votes on a URL for the active tags */
  votes(url: string): Vote[];
  signedIn: boolean;
  /** a pinned subdomain: no votes or edits here, save only */
  pinned?: boolean;
}

const GONE: Record<Gone, string> = { deleted: 'deleted by its source', vanished: 'source vanished', dropped: 'no longer published' };

const act = (name: string, label: string, title: string, cls = ''): string =>
  `<span class="net-act ${cls}" data-act="${name}" role="button" tabindex="0" title="${esc(title)}">${label}</span>`;

/** Thumbnails load only for links someone followed holds: an upvote alone doesn't earn the viewer's IP. */
function thumb(l: NetLink): string {
  if (!l.holders.length || !l.thumbnail || !isThumbnailUrl(l.thumbnail)) return '';
  return `<div class="card-thumb"><img src="${esc(l.thumbnail)}" alt="" loading="lazy" referrerpolicy="no-referrer"></div>`;
}

/** Cards for the networked app: data-act attributes instead of inline handlers, so the page runs under a strict CSP. */
export function renderNetCards(links: readonly NetLink[], o: CardOptions): string {
  return links.map(l => {
    const all = parseTags(l.tags);
    const tags = [...all.filter(isUserTag).sort(), ...all.filter(t => !isUserTag(t)).sort()];
    let domain = l.url;
    try { domain = new URL(l.url).hostname.replace(/^www\./, ''); } catch { /* keep the URL */ }
    const mine = o.votes(l.url);
    const up = mine.length > 0 && mine.every(v => v === 1);
    const down = mine.length > 0 && mine.every(v => v === -1);
    const score = l.score ?? 0;
    const meta = [domain, formatDate(l.added)];
    if (l.mine) meta.push('yours');
    if (l.via) meta.push(`via ${l.via}`);
    const tagScores = l.tagScores.length
      ? `<span class="tag-scores">${l.tagScores.map(([t, n]) => `${esc(t)} ${n}`).join(' · ')}</span>` : '';
    const save = o.pinned || (o.signedIn && !l.mine) ? act('save', 'save', 'Save to your trove') : '';
    const own = o.signedIn && l.mine && !o.pinned
      ? `<div class="card-actions">${act('edit', '✏️', 'Edit', 'card-edit-btn')}${act('delete', '🗑️', 'Delete from your trove', 'card-delete-btn')}</div>` : '';
    return `
    <a class="link-anchor" href="${esc(l.url)}" target="_blank" rel="noopener" draggable="false">
      <div class="link${l.gone ? ' gone' : ''}" data-url="${esc(l.url)}"${tags.length ? ` data-tags="${esc(tags.join(' '))}"` : ''}>
        <div class="card-body">
          ${o.pinned ? '' : `<div class="card-rating">
            ${act('up', '👍', 'Thumbs up', `vote-up${up ? ' on' : ''}`)}
            <span class="rating-value ${score > 0 ? 'positive' : score < 0 ? 'negative' : 'zero'}">${score}</span>
            ${act('down', '👎', 'Thumbs down', `vote-down${down ? ' on' : ''}`)}
          </div>`}
          <div class="card-left">
            <div class="title-row"><span class="title">${esc(l.title || l.url)}</span>${l.gone ? ` <span class="gone-mark">${GONE[l.gone]}</span>` : ''}</div>
            <span class="meta-line">${esc(meta.join(' · '))}</span>
            ${tagScores}
            ${l.notes ? `<div class="notes">${esc(l.notes)}</div>` : ''}
            <div class="card-bottom"><span class="tags">${tags.map(renderTag).join(' ')}</span>${o.signedIn && !o.pinned ? act('addtag', '+', 'Add tags', 'add-tag-btn') : ''}${save}</div>
          </div>
          ${thumb(l)}
          ${own}
        </div>
      </div>
    </a>`;
  }).join('');
}
