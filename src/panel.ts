// The "add to trove" panel, in a closed shadow root on any page: the bookmarklet and the browser extension both show it.
import { initAutocomplete } from './autocomplete';

declare var trustedTypes: { createPolicy(name: string, rules: { createHTML: (s: string) => string }): { createHTML: (s: string) => string } } | undefined;

export interface PanelFields { url: string; title: string; tags: string; notes: string }

export type PanelStatus = (msg: string, cls?: 'ok' | 'err') => void;

export interface PanelOptions {
  /** the site's name, for the header */
  name: string;
  url: string;
  title: string;
  selection: string;
  tags(): Promise<string[]>;
  /** resolves true to close the panel, false to keep it open (after an error) */
  submit(f: PanelFields, status: PanelStatus): Promise<boolean>;
  onClose?(): void;
}

export function showPanel(o: PanelOptions): void {
  if (document.getElementById('trove-bookmarklet-widget')) return;
  const pageUrl = o.url;
  const pageTitle = o.title;
  const selection = o.selection;

  // Trusted Types policy to bypass YouTube's require-trusted-types-for directive
  const tt = (typeof trustedTypes !== 'undefined' && trustedTypes.createPolicy)
    ? trustedTypes.createPolicy('trove', { createHTML: (s: string) => s })
    : { createHTML: (s: string) => s };

  const host = document.createElement('div');
  host.id = 'trove-bookmarklet-widget';
  // pinned on <html>: Substack's body scrolls, and Firefox skips painting fixed boxes placed far down it
  host.style.cssText = ['display:block', 'visibility:visible', 'position:fixed', 'top:12px', 'right:12px', 'left:auto', 'bottom:auto',
    'z-index:2147483647', 'margin:0', 'padding:0', 'transform:none', 'opacity:1'].map(d => `${d}!important`).join(';');
  // vimium etc. skip keys only when the retargeted activeElement looks editable
  host.setAttribute('contenteditable', 'true');
  document.documentElement.appendChild(host);
  const shadow = host.attachShadow({ mode: 'closed' });

  // Use adoptedStyleSheets to bypass CSP restrictions (e.g. YouTube)
  const sheet = new CSSStyleSheet();
  sheet.replaceSync(`
    * { box-sizing: border-box; margin: 0; padding: 0; }
    .panel {
      width: 340px; background: #fff; color-scheme: light; border: 1px solid #ccc; border-radius: 8px;
      box-shadow: 0 4px 24px rgba(0,0,0,0.2); font-family: system-ui, sans-serif; font-size: 14px; color: #333;
    }
    .header { display: flex; justify-content: space-between; align-items: center; padding: 10px 14px; border-bottom: 1px solid #eee; }
    .header strong { font-size: 15px; }
    .close { cursor: pointer; font-size: 20px; color: #999; line-height: 1; background: none; border: none; }
    .close:hover { color: #333; }
    .body { padding: 12px 14px; display: flex; flex-direction: column; gap: 8px; }
    label { font-size: 12px; color: #666; }
    input, textarea { width: 100%; padding: 6px 8px; font-size: 14px; border: 1px solid #ccc; border-radius: 4px; font-family: inherit; background: #fff; color: #333; }
    textarea { resize: vertical; min-height: 48px; }
    .tags-wrap { position: relative; }
    .suggestions {
      display: none; position: absolute; left: 0; right: 0; top: 100%;
      background: #fff; border: 1px solid #ddd; border-radius: 4px;
      box-shadow: 0 2px 8px rgba(0,0,0,0.1); max-height: 150px; overflow-y: auto; z-index: 10;
    }
    .suggestions.open { display: block; }
    .suggestions .tag-option { padding: 4px 8px; cursor: pointer; }
    .suggestions .tag-option:hover, .suggestions .tag-option.active { background: #f0f6ff; }
    button.submit {
      padding: 8px; font-size: 14px; cursor: pointer; border: 1px solid #ccc; border-radius: 4px;
      background: #f5f5f5; width: 100%;
    }
    button.submit:hover { background: #e5e5e5; }
    button.submit:disabled { opacity: 0.5; cursor: default; }
    .status { font-size: 13px; text-align: center; min-height: 1.2em; }
    .status.ok { color: #2a2; }
    .status.err { color: #c22; }
  `);
  shadow.adoptedStyleSheets = [sheet];

  const panel = document.createElement('div');
  panel.className = 'panel';
  panel.innerHTML = tt.createHTML(`
    <div class="header"><strong>add to ${o.name.replace(/</g, '&lt;')}</strong><button class="close">&times;</button></div>
    <div class="body">
      <label>URL</label>
      <input type="text" id="tw-url" value="${pageUrl.replace(/"/g, '&quot;')}" />
      <label>Title</label>
      <input type="text" id="tw-title" value="${pageTitle.replace(/"/g, '&quot;')}" placeholder="Page title" />
      <label>Tags</label>
      <div class="tags-wrap">
        <input type="text" id="tw-tags" placeholder="Tags (space-separated)" autocomplete="off" />
        <div class="suggestions" id="tw-suggestions"></div>
      </div>
      <label>Notes</label>
      <textarea id="tw-notes" rows="3" placeholder="Select text on page to pull a quote">${selection.replace(/</g, '&lt;')}</textarea>
      <button class="submit" id="tw-submit">Add</button>
      <div class="status" id="tw-status"></div>
    </div>`) as unknown as string;
  shadow.appendChild(panel);

  const $ = (id: string) => shadow.getElementById(id);
  ($('tw-tags') as HTMLInputElement).focus();

  const keyGuard = new AbortController();
  const closeWidget = () => { keyGuard.abort(); host.remove(); o.onClose?.(); };

  // window capture runs before page document-capture listeners; composed:false clone stays in the shadow
  for (const type of ['keydown', 'keyup', 'keypress']) {
    window.addEventListener(type, (e) => {
      const ke = e as KeyboardEvent;
      if (!ke.isTrusted || !ke.composedPath().includes(host)) return;
      ke.stopPropagation();
      const clone = new KeyboardEvent(ke.type, {
        key: ke.key, code: ke.code, location: ke.location, repeat: ke.repeat, isComposing: ke.isComposing,
        ctrlKey: ke.ctrlKey, shiftKey: ke.shiftKey, altKey: ke.altKey, metaKey: ke.metaKey,
        bubbles: true, cancelable: true, composed: false,
      });
      if (!(shadow.activeElement ?? panel).dispatchEvent(clone)) ke.preventDefault();
    }, { capture: true, signal: keyGuard.signal });
  }

  panel.querySelector('.close')!.addEventListener('click', closeWidget);

  let allTags: string[] = [];
  o.tags().then(t => { allTags = t; }).catch(() => {});
  initAutocomplete($('tw-tags') as HTMLInputElement, $('tw-suggestions') as HTMLElement, () => allTags, { maxResults: 8 });

  panel.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.defaultPrevented) {
      e.preventDefault();
      ($('tw-submit') as HTMLButtonElement).click();
    }
  });

  const fieldValue = (id: string) => ($(id) as HTMLInputElement | HTMLTextAreaElement | null)?.value.trim() ?? '';
  const status: PanelStatus = (msg, cls) => {
    $('tw-status')!.textContent = msg;
    $('tw-status')!.className = `status ${cls ?? ''}`;
  };
  const button = $('tw-submit') as HTMLButtonElement;
  button.addEventListener('click', async () => {
    button.disabled = true;
    const f = { url: fieldValue('tw-url'), title: fieldValue('tw-title'), tags: fieldValue('tw-tags'), notes: fieldValue('tw-notes') };
    if (await o.submit(f, status).catch(e => { status((e as Error).message, 'err'); return false; })) closeWidget();
    else button.disabled = false;
  });
}
