import { run, disconnect, onDetach } from './debugger.js';
import { describe, identify } from './monitor.js';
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

// Connected agents, in order of their first request. An agent may use several
// connections. Forget it when the last one closes.
const agents = new Set();
const popups = new Set();
let canDisconnect = false;
let pushing;
function snapshot() {
  const on = status === 'on' && allowed(port);
  const clients = [...(on ? agents : [])].map(({ id, name, project, host, actions, action, running, at }) => ({
    id, name, project, host, actions, action: [...running].at(-1)?.action ?? action, active: running.size > 0, at,
  }));
  return { on, canDisconnect, clients };
}
function push() {
  clearTimeout(pushing);
  pushing = undefined;
  const state = snapshot();
  for (const popup of popups) popup.postMessage(state);
}
function changed() {
  if (popups.size) pushing ??= setTimeout(push, 100);
}
function join(identity, close) {
  const { key, ...labels } = identify(identity);
  let agent = key && [...agents].find((a) => a.key === key);
  if (!agent) {
    // A new ID for each group keeps an old Disconnect button from reaching its successor.
    agent = {
      id: crypto.randomUUID(), key, ...labels,
      actions: 0, action: 'Idle', at: Date.now(), running: new Set(), connections: new Set(),
    };
    agents.add(agent);
  }
  agent.connections.add(close);
  changed();
  return agent;
}
function leave(agent, close) {
  agent.connections.delete(close);
  if (!agent.connections.size) agents.delete(agent);
  changed();
}
function begin(agent, method) {
  if (method === 'ping') return () => {};
  const call = { action: describe(method) };
  agent.running.add(call);
  agent.actions++;
  const touch = () => {
    agent.action = call.action;
    agent.at = Date.now();
    changed();
  };
  touch();
  return () => {
    agent.running.delete(call);
    touch();
  };
}

async function stop(state = 'off') {
  const current = ++revision;
  clearTimeout(timer);
  const old = port;
  port = null;
  until = 0;
  agents.clear();
  disconnect();
  old?.disconnect();
  status = state;
  changed();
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
      canDisconnect = m.disconnect === true;
      changed();
      return indicate('On');
    }
    if (status !== 'on' || !Array.isArray(m)) return stop('error');
    const [channel, request] = m;
    let client = clients.get(channel);
    if (!request) {
      if (client) {
        disconnect(client);
        leave(client.agent, client.close);
      }
      clients.delete(channel);
      return;
    }
    // After a disconnect, ignore requests still in the pipe until the helper confirms.
    if (client === null) return;
    if (!client) {
      const active = () => allowed(p) && clients.get(channel) === client;
      const post = (packet) => {
        if (active()) p.postMessage([channel, packet]);
      };
      const close = () => {
        clients.set(channel, null);
        disconnect(client);
        leave(client.agent, close);
        p.postMessage([channel]);
      };
      client = { active, post, close, agent: join(request.client, close) };
      clients.set(channel, client);
    }
    const { id } = request;
    const finish = begin(client.agent, request.method);
    try {
      const result = await run(request, client);
      client.post({ id, result: result ?? null });
    } catch (e) {
      client.post({ id, error: { message: String(e.message || e) } });
    } finally {
      finish();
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
const fromPopup = (s) => !s.tab && s.id === chrome.runtime.id && s.url === chrome.runtime.getURL('popup.html');
chrome.runtime.onConnect.addListener((popup) => {
  if (popup.name !== 'monitor' || !fromPopup(popup.sender)) return popup.disconnect();
  popups.add(popup);
  popup.onDisconnect.addListener(() => popups.delete(popup));
  popup.onMessage.addListener((m) => {
    const agent = canDisconnect && allowed(port) && [...agents].find((a) => a.id === m?.disconnect);
    if (agent) for (const close of [...agent.connections]) close();
    push();
  });
  popup.postMessage(snapshot());
});
chrome.runtime.onMessage.addListener((m, s, respond) => {
  if (!fromPopup(s)) return;
  ready
    .then(async () => {
      if (m.action === 'off') await stop();
      if (m.action === 'on') {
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
        if (revision === current) connect(deadline);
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
