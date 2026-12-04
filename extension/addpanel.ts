import { showPanel, type PanelFields } from '../src/panel';
import { siteName } from '../src/sitename';
import { ext, ORIGIN } from './auth';

export interface AddReply { progress?: string; ok?: boolean; error?: string }

function save(fields: PanelFields, status: (msg: string, cls?: 'ok' | 'err') => void): Promise<boolean> {
  return new Promise(resolve => {
    const port = ext.runtime.connect({ name: 'add' });
    let done = false;
    port.onMessage.addListener(m => {
      const r = m as AddReply;
      if (r.progress) return status(r.progress);
      done = true;
      port.disconnect();
      if (!r.ok) {
        status(`${r.error || 'Failed'} (log: extension options)`, 'err');
        return resolve(false);
      }
      status('Added!', 'ok');
      setTimeout(() => resolve(true), 800);
    });
    port.onDisconnect.addListener(() => {
      if (done) return;
      status('The extension stopped before saving; try again', 'err');
      resolve(false);
    });
    status('Saving...');
    port.postMessage(fields);
  });
}

/** The add panel for a page: injected into it, or in the extension's own window when the page refuses scripts. */
export function addPanel(page: { url: string; title: string; selection: string }, onClose?: () => void): void {
  showPanel({
    name: siteName(new URL(ORIGIN).hostname),
    ...page,
    tags: async () => (await ext.runtime.sendMessage({ type: 'tags' })) as string[],
    submit: save,
    onClose,
  });
}
