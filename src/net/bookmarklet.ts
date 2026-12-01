// The networked app's bookmarklet: no token or DOM on the visited page, just a popup on the app origin.
declare var __TROVE_ADD__: string;

(function () {
  const u = new URL(__TROVE_ADD__);
  u.searchParams.set('url', location.href);
  u.searchParams.set('title', document.title || '');
  const sel = String(window.getSelection() || '').slice(0, 2000);
  if (sel) u.searchParams.set('notes', sel);
  if (!window.open(u.toString(), 'trove-add', 'popup,width=460,height=600')) location.href = u.toString();
})();
