import { run, disconnect, listening, onDetach } from './debugger.js';
import { counter, describe, identify } from './monitor.js';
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
  const clients = [...(on ? agents : [])].map((agent) => {
    const { id, name, project, host, session, run, captures, inputs, calls, action, running, at } = agent;
    return {
      id, name, project, host, session, run, captures, inputs, calls, actions: captures + inputs + calls,
      action: [...running].at(-1)?.action ?? action, active: running.size > 0,
      listening: [...agent.connections].some(listening), at,
    };
  });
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
function join(identity, client) {
  const { key, ...labels } = identify(identity);
  let agent = key && [...agents].find((a) => a.key === key);
  if (!agent) {
    // A new ID for each group keeps an old Disconnect button from reaching its successor.
    agent = {
      id: crypto.randomUUID(), key, ...labels,
      captures: 0, inputs: 0, calls: 0, action: 'Idle', at: Date.now(),
      running: new Set(), connections: new Set(),
    };
    agents.add(agent);
  }
  agent.connections.add(client);
  changed();
  return agent;
}
function leave(client) {
  const { agent } = client;
  agent.connections.delete(client);
  // Chrome may never settle a call, so don't wait for it to stop showing as active.
  for (const call of agent.running) if (call.client === client) end(agent, call);
  if (!agent.connections.size) agents.delete(agent);
  changed();
}
function begin(client, method) {
  if (method === 'ping') return () => {};
  const { agent } = client;
  const call = { client, action: describe(method) };
  agent.running.add(call);
  agent[counter(call.action)]++;
  agent.at = Date.now();
  changed();
  return () => end(agent, call);
}
function end(agent, call) {
  if (agent.running.delete(call)) {
    agent.action = call.action;
    agent.at = Date.now();
  }
  // Even after its connection closed, a detach may have ended another agent's subscription.
  changed();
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
  indicate(state === 'error' ? 'Off. Can’t connect' : state === 'saveError' ? 'Off. Couldn’t save setting' : 'Off');
  try {
    await chrome.storage.local.set({ debugUntil: 0 });
  } catch {
    if (revision !== current) return;
    try {
      await chrome.storage.local.remove('debugUntil');
    } catch {
      if (revision !== current) return;
      status = 'unsaved';
      indicate('Off, but may turn back on');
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
function indicateOn() {
  if (until === -1) return indicate('On until you turn it off');
  const end = new Date(until);
  const dateStyle = end.toDateString() === new Date().toDateString() ? undefined : 'medium';
  indicate(`On until ${end.toLocaleString(undefined, { dateStyle, timeStyle: 'medium' })}`);
}
function connect(deadline) {
  if (!valid(deadline)) return stop();
  until = deadline;
  schedule();
  if (port) {
    if (status === 'on') indicateOn();
    return;
  }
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
      return indicateOn();
    }
    if (status !== 'on' || !Array.isArray(m)) return stop('error');
    const [channel, request] = m;
    let client = clients.get(channel);
    if (!request) {
      if (client) {
        disconnect(client);
        leave(client);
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
        leave(client);
        p.postMessage([channel]);
      };
      client = { active, post, close };
      client.agent = join(request.client, client);
      clients.set(channel, client);
    }
    const { id } = request;
    const finish = begin(client, request.method);
    try {
      let result = await run(request, client);
      if (request.method === 'debugger.events') {
        result = { ...result, accessRemainingMs: until === -1 ? null : until - Date.now() };
      }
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
  changed();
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
    if (agent) for (const client of [...agent.connections]) client.close();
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
