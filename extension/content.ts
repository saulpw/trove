import { showPanel } from '../src/panel';
import { ext } from './auth';

showPanel({
  url: location.href,
  title: document.title || '',
  selection: String(window.getSelection() || '').slice(0, 2000),
  tags: async () => (await ext.runtime.sendMessage({ type: 'tags' })) as string[],
  submit: async (fields, status) => {
    status('Saving...');
    const r = (await ext.runtime.sendMessage({ type: 'add', fields })) as { ok: boolean; error?: string };
    if (!r?.ok) {
      status(r?.error || 'Failed', 'err');
      return false;
    }
    status('Added!', 'ok');
    await new Promise(res => setTimeout(res, 800));
    return true;
  },
});
