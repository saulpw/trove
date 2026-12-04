/** The site's name, from its hostname less the TLD: goodlinks.pw -> goodlinks.  An IP address or bare host is "trove". */
export function siteName(host = location.hostname): string {
  const labels = host.split('.');
  if (labels.length < 2 || /^\d+$/.test(labels[labels.length - 1])) return 'trove';
  return labels.slice(0, -1).join('.');
}

const cap = (s: string): string => s.charAt(0).toUpperCase() + s.slice(1);

/** Fill `[data-site]` elements ("cap" capitalizes) and the title's trailing name. */
export function applySiteName(name = siteName()): void {
  for (const el of document.querySelectorAll<HTMLElement>('[data-site]')) el.textContent = el.dataset.site === 'cap' ? cap(name) : name;
  document.title = document.title.replace(/(^| - )trove$/, `$1${name}`);
}
