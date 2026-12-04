import { ext, session, type LogEntry } from './auth';

const $ = (id: string): HTMLElement => document.getElementById(id)!;
const time = (t: number): string => new Date(t).toLocaleString();

async function render(): Promise<void> {
  const s = await session();
  $('who').textContent = s ? `${s.email || '?'}, token until ${time(s.expiresAt)}` : 'logged out';
  const entries = ((await ext.storage.local.get('log')).log as LogEntry[] | undefined) ?? [];
  $('log').innerHTML = '';
  for (const e of entries) {
    const li = document.createElement('li');
    li.textContent = `${time(e.at)} ${e.kind}: ${e.detail}`;
    if (!e.ok) li.className = 'err';
    $('log').append(li);
  }
}

($('redirect') as HTMLInputElement).value = ext.identity.getRedirectURL();
document.addEventListener('click', e => {
  const type = (e.target as HTMLElement).closest<HTMLElement>('button[data-type]')?.dataset.type;
  if (type) void ext.runtime.sendMessage({ type }).then(render);
});
void render();
