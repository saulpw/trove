import { addPanel } from './addpanel';

const q = new URLSearchParams(location.search);
document.title = `add ${q.get('title') || q.get('url') || 'a link'}`;
addPanel({ url: q.get('url') ?? '', title: q.get('title') ?? '', selection: '' }, () => window.close());
