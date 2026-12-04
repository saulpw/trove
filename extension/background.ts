import { checkDrive, ext, log, login, session } from './auth';

const RENEW = 'renew';

async function renew(kind: string): Promise<void> {
  if (!(await session())) return;
  try {
    const s = await login(false);
    await log(kind, true, s.email);
  } catch (e) {
    await log(kind, false, (e as Error).message);
  }
}

async function handle(type: string): Promise<unknown> {
  try {
    if (type === 'login') {
      const s = await login(true);
      await log('login', true, s.email);
    } else if (type === 'renew') {
      await renew('renew-now');
    } else if (type === 'drive') {
      const s = await session();
      if (!s) throw new Error('not logged in');
      await log('drive', true, await checkDrive(s.token));
    }
  } catch (e) {
    await log(type, false, (e as Error).message);
  }
  return null;
}

ext.alarms.create(RENEW, { periodInMinutes: 50 });
ext.alarms.onAlarm.addListener(a => { if (a.name === RENEW) void renew('renew-alarm'); });
ext.runtime.onStartup.addListener(() => { void renew('renew-startup'); });
ext.runtime.onMessage.addListener((msg, _sender, reply) => {
  void handle(msg.type).then(reply);
  return true;
});
