import { ext } from './auth';
import { addPanel } from './addpanel';

try {
  addPanel({ url: location.href, title: document.title || '', selection: String(window.getSelection() || '').slice(0, 2000) });
} catch (e) {
  void ext.runtime.sendMessage({ type: 'panel-failed', url: location.href, title: document.title || '', error: (e as Error).message });
}
