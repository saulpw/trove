// Bookmarklet widget — injected onto external pages via inline javascript: URL
// Closure variables (__TROVE_SUBMIT__ etc.) are defined in the wrapping scope
// constructed by net/app.ts bookmarkletHref()
import { showPanel } from './panel';
import { siteName } from './sitename';

declare var __TROVE_SUBMIT__: string;
declare var __TROVE_URL__: string;
declare var __TROVE_TITLE__: string;
declare var __TROVE_SEL__: string;

(function() {
  const submitBase = (typeof __TROVE_SUBMIT__ !== 'undefined' && __TROVE_SUBMIT__) || location.origin + '/_submit';
  const origin = new URL(submitBase).origin;

  showPanel({
    name: siteName(new URL(submitBase).hostname),
    url: (typeof __TROVE_URL__ !== 'undefined' && __TROVE_URL__) || location.href,
    title: (typeof __TROVE_TITLE__ !== 'undefined' && __TROVE_TITLE__) || document.title || '',
    selection: (typeof __TROVE_SEL__ !== 'undefined' && __TROVE_SEL__) || '',
    tags: async () => {
      const text = await fetch(origin + '/tags.jsonl').then(r => r.ok ? r.text() : '');
      const tags: string[] = [];
      for (const line of text.trim().split(/\r?\n/)) {
        try { const t = line && JSON.parse(line).tag; if (t) tags.push(t); } catch {}
      }
      return tags;
    },
    // the Drive login lives on the trove origin, so /submit saves in a popup there
    submit: async f => {
      const submitUrl = new URL(submitBase);
      for (const [k, v] of Object.entries(f)) submitUrl.searchParams.set(k, v);
      // wombat-escape: archive.org rewrites window.open(url); blob popup meta-refreshes itself to live trove
      const esc = submitUrl.toString().replace(/&/g, '&amp;').replace(/"/g, '&quot;');
      const blobUrl = URL.createObjectURL(new Blob(
        [`<!doctype html><meta charset=utf-8><meta http-equiv=refresh content="0;url=${esc}">`],
        { type: 'text/html' }));
      window.open(blobUrl, 'trove-submit', 'popup,width=420,height=240');
      return true;
    },
  });
})();
