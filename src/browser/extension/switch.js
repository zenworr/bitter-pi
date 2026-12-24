import { run, disconnect, onDetach } from './debugger.js';
let port, timer;
let revision = 0;
// Chromium loads PNGs asynchronously. Keep rapid switch changes in order.
let icon = Promise.resolve();
function indicate(label) {
  chrome.action.setTitle({ title: `Bitter Browser: ${label}` });
  icon = icon.then(() => {
    const dot = status === 'on' ? 'on' : 'off';
    const path = Object.fromEntries([16, 24, 32, 48].map(n => [n, `icons/${dot}-${n}.png`]));
    return chrome.action.setIcon({ path });
  }).catch(console.error);
}
// A native messaging port keeps the worker alive. Recheck the absolute
// deadline on every request and after startup, even if a timer was suspended.
let until = 0;
let status = 'off';
const valid = (t) => t === -1 || (Number.isSafeInteger(t) && t > Date.now());
const allowed = (p) => p === port && !!p && valid(until);
async function stop(state = 'off') {
  const current = ++revision;
  clearTimeout(timer);
  const old = port;
  port = null;
  until = 0;
  disconnect();
  old?.disconnect();
  status = state;
  indicate(state === 'error' ? 'Off — can’t connect' : state === 'saveError' ? 'Off — can’t save duration' : 'Off');
  try {
    await chrome.storage.local.set({ debugUntil: 0 });
  } catch {
    if (revision !== current) return;
    try {
      await chrome.storage.local.remove('debugUntil');
    } catch {
      if (revision !== current) return;
      status = 'unsaved';
      indicate('Off — setting not saved');
      // Neither operation fired storage.onChanged. Notify an open popup, if any.
      chrome.runtime.sendMessage({ action: 'unsaved' }).catch(() => {});
    }
  }
}
function schedule() {
  clearTimeout(timer);
  if (!valid(until)) return stop();
  if (until !== -1) timer = setTimeout(schedule, Math.min(60000, until - Date.now()));
}
function connect(deadline) {
  if (!valid(deadline)) return stop();
  until = deadline;
  schedule();
  if (port) return;
  status = 'connecting';
  indicate('Connecting…');
  const p = (port = chrome.runtime.connectNative('org.bitter_browser.host'));
  p.onDisconnect.addListener(() => {
    void chrome.runtime.lastError;
    if (port === p) stop('error');
  });
  const clients = new Map();
  p.onMessage.addListener(async (m) => {
    if (p !== port) return;
    if (!allowed(p)) return stop();
    if (m.ready === 4) {
      status = 'on';
      return indicate('On');
    }
    if (status !== 'on' || !Array.isArray(m)) return stop('error');
    const [channel, request] = m;
    let client = clients.get(channel);
    if (!request) {
      if (client) disconnect(client);
      clients.delete(channel);
      return;
    }
    if (!client) {
      const active = () => allowed(p) && clients.has(channel);
      const post = (packet) => {
        if (active()) p.postMessage([channel, packet]);
      };
      client = { active, post };
      clients.set(channel, client);
    }
    const { id } = request;
    try {
      const result = await run(request, client);
      client.post({ id, result: result ?? null });
    } catch (e) {
      client.post({ id, error: { message: String(e.message || e) } });
    }
  });
}
chrome.debugger.onDetach.addListener((target, reason) => {
  onDetach(target, reason);
  if (reason === 'canceled_by_user') stop();
});
const ready = chrome.storage.local.get('debugUntil').then(({ debugUntil }) => {
  if (!revision) return connect(debugUntil);
});
chrome.runtime.onStartup.addListener(() => ready);
chrome.runtime.onInstalled.addListener(() => ready);
chrome.runtime.onMessage.addListener((m, s, respond) => {
  if (s.tab || s.id !== chrome.runtime.id || s.url !== chrome.runtime.getURL('popup.html')) return;
  ready
    .then(async () => {
      if (m.action === 'off') await stop();
      if (m.action === 'on' || (m.action === 'renew' && m.until === until && valid(until))) {
        const ms = m.ms;
        if (ms !== -1 && (!Number.isSafeInteger(ms) || ms < 1000 || ms > 315360000000))
          throw Error('Invalid duration');
        const deadline = ms === -1 ? -1 : Date.now() + ms;
        const current = ++revision;
        try {
          await chrome.storage.local.set({ debugUntil: deadline });
        } catch {
          if (revision === current) await stop('saveError');
        }
        if (revision === current && (m.action === 'on' || valid(until))) connect(deadline);
      }
      if (port && !valid(until)) await stop();
      respond({ status, until });
    })
    .catch(async () => {
      await stop('error');
      respond({ status, until });
    });
  return true;
});
