import { initAutocomplete } from '../autocomplete';
import { esc } from '../render';
import { closeSidebarMenu } from '../tags';
import { aliasTargets, ownGroups, suggestionGroups, tagGroup, type AliasGroup } from './alias-model';
import type { Folded } from './core/fold';
import type { Follows } from './follows';
import type { OwnTrove } from './own';
import { SELF } from './sync';

export interface AliasHost {
  folded(): Folded;
  own(): OwnTrove | null;
  follows(): Follows;
  tagNames(): string[];
  onSettings(): boolean;
}

const $ = <T extends HTMLElement = HTMLElement>(id: string): T => document.getElementById(id) as T;

function renderGroup(g: AliasGroup, signedIn: boolean): string {
  const off = signedIn ? '' : ' disabled';
  const cands = g.candidates.map(c => `<label class="check"><input type="checkbox" value="${esc(c.tag)}"${c.checked ? ' checked' : ''}${off}> <span class="tag">${esc(c.tag)}</span>${c.why ? ` <span class="alias-why">${esc(c.why)}</span>` : ''}</label>`).join('');
  const keep = g.candidates.length && g.mine?.v !== -1 ? `<button type="button" data-act="alias-keep"${off}>keep as itself</button>` : '';
  const clear = g.mine && g.mine.v !== 0 ? `<button type="button" data-act="alias-clear"${off}>remove my choice</button>` : '';
  return `<div class="alias-group" data-from="${esc(g.from)}">
    <div class="alias-head"><span class="tag">${esc(g.from)}</span> <span class="alias-state">${esc(g.state)}</span></div>
    ${cands ? `<div class="alias-cands">${cands}</div>` : ''}
    <div class="alias-more"><input class="alias-other" type="text" autocomplete="off" placeholder="other tags…"${off}><div class="tag-autocomplete-dropdown"></div></div>
    <div class="alias-acts"><button type="button" data-act="alias-save"${off}>treat as checked</button>${keep}${clear}</div>
  </div>`;
}

/** Aliases: every suggestion and own alias in the settings section, one tag in the "treat as…" popup from a tag menu. */
export function initAliasPanel(host: AliasHost): { menuItem(tag: string): string; render(): void } {
  const panel = $('alias-panel');
  let only = '';
  const shown = new Map<HTMLElement, string>();

  function fill(box: HTMLElement, html: string): void {
    if (shown.get(box) === html) return;
    shown.set(box, html);
    box.innerHTML = html;
    for (const input of box.querySelectorAll<HTMLInputElement>('.alias-other')) {
      initAutocomplete(input, input.nextElementSibling as HTMLElement, host.tagNames);
    }
  }

  function render(): void {
    const f = host.folded();
    const follows = host.follows().follows();
    const names = host.follows().names();
    const signedIn = !!host.own();
    if (!panel.hidden) fill($('alias-groups'), renderGroup(tagGroup(f, follows, names, only), signedIn));
    if (!host.onSettings()) return;
    const sugg = suggestionGroups(f, follows, names);
    const mine = ownGroups(f, follows, names);
    fill($('settings-aliases'), `<h3>Suggested</h3>${sugg.map(g => renderGroup(g, signedIn)).join('') || '<p class="hint">None.</p>'}`
      + `<h3>Yours</h3>${mine.map(g => renderGroup(g, signedIn)).join('') || '<p class="hint">None.</p>'}`);
  }

  function open(tag: string): void {
    only = tag;
    shown.delete($('alias-groups'));
    $('alias-title').textContent = `Treat ${tag} as…`;
    $('alias-status').textContent = '';
    panel.hidden = false;
    render();
    $('alias-groups').querySelector<HTMLInputElement>('.alias-other')?.focus();
  }

  function act(el: HTMLElement, status: (msg: string) => void): void {
    const o = host.own();
    const box = el.closest<HTMLElement>('.alias-group');
    if (!o || !box) return;
    const from = box.dataset.from!;
    const checked = [...box.querySelectorAll<HTMLInputElement>('.alias-cands input:checked')].map(i => i.value);
    const all = [...box.querySelectorAll<HTMLInputElement>('.alias-cands input')].map(i => i.value);
    const targets = aliasTargets(from, checked, box.querySelector<HTMLInputElement>('.alias-other')!.value);
    switch (el.dataset.act) {
      case 'alias-save':
        if (!targets) { status('Tags are single words, no slashes.'); return; }
        if (!targets.length) { status(`Check or type at least one tag for ${from}.`); return; }
        o.alias(from, targets.join(' '), 1);
        status(`${from} now also shows under ${targets.join(', ')}.`);
        break;
      case 'alias-keep':
        o.alias(from, all.filter(t => t !== from).join(' '), -1);
        status(`${from} stays as itself.`);
        break;
      case 'alias-clear': {
        const mine = host.folded().aliases.get(SELF)?.get(from);
        if (mine) o.alias(from, mine.to, 0);
        status(`Your choice for ${from} is removed.`);
        break;
      }
    }
  }

  const onMenuClick = (e: Event): void => {
    const el = (e.target as HTMLElement).closest<HTMLElement>('[data-act="treat-as"]');
    if (!el) return;
    e.preventDefault();
    e.stopPropagation();
    closeSidebarMenu();
    open(el.dataset.tag!);
  };
  $('links').addEventListener('click', onMenuClick);
  $('tag-sidebar').addEventListener('click', onMenuClick);
  $('alias-close').addEventListener('click', () => { panel.hidden = true; });
  panel.addEventListener('click', e => {
    if (e.target === panel) { panel.hidden = true; return; }
    const el = (e.target as HTMLElement).closest<HTMLElement>('button[data-act]');
    if (el) act(el, msg => { $('alias-status').textContent = msg; });
  });
  $('settings-aliases').addEventListener('click', e => {
    const el = (e.target as HTMLElement).closest<HTMLElement>('button[data-act]');
    if (!el) return;
    e.stopPropagation();
    act(el, msg => { $('aliases-status').textContent = msg; });
  });

  return {
    menuItem: tag => `<span data-act="treat-as" data-tag="${esc(tag)}">treat as…</span>`,
    render,
  };
}
