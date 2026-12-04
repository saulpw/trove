import { TAGS_KEY, USER_KEY } from '../src/net/session';
import { ext } from './auth';

// on the trove site: its follows' tags feed the panel's autocomplete, its account is the login hint
let tags: unknown = [];
let user = '';
try {
  tags = JSON.parse(localStorage.getItem(TAGS_KEY) ?? '[]');
  user = JSON.parse(localStorage.getItem(USER_KEY) ?? 'null')?.email ?? '';
} catch { /* storage blocked */ }
if (Array.isArray(tags) && tags.length) void ext.runtime.sendMessage({ type: 'site', tags, user });
document.getElementById('get-extension')?.remove();
