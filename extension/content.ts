import { ext } from './auth';
import { addPanel } from './addpanel';

try {
  addPanel({ url: location.href, title: document.title || '', selection: String(window.getSelection() || '').slice(0, 2000) });
  const host = document.getElementById('trove-bookmarklet-widget');
  const r = host?.getBoundingClientRect();
  const hit = r && document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2);
  const where = r ? `${Math.round(r.width)}x${Math.round(r.height)} at ${Math.round(r.x)},${Math.round(r.y)}` : 'no panel element';
  void ext.runtime.sendMessage({ type: 'panel-shown', detail: `${location.href}: ${where}, ${hit === host ? 'on top' : `covered by ${hit?.nodeName ?? 'nothing'}`}` });
} catch (e) {
  void ext.runtime.sendMessage({ type: 'panel-failed', url: location.href, title: document.title || '', error: (e as Error).message });
}
