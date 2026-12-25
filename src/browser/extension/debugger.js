// Share each attachment until the last connection using it leaves.
const sessions = new Map();
const key = (target) => target.tabId ?? target.targetId;
function emit(s, packet) {
  for (const client of s.subscribers) client.post(packet);
}
function forget(s, reason) {
  for (const id of s.ids) if (sessions.get(id) === s) sessions.delete(id);
  if (reason) emit(s, { ...s.target, method: 'debugger.onDetach', params: { reason } });
  s.clients.clear();
  s.subscribers.clear();
}
function detach(s) {
  return (s.closing ??= s.ready.then(async () => {
    if (sessions.get(key(s.target)) !== s) return;
    try {
      await chrome.debugger.detach(s.target);
      forget(s, 'detached');
    } finally {
      s.closing = undefined;
    }
  }));
}
export function disconnect(client) {
  for (const [id, s] of sessions) {
    if (id !== key(s.target)) continue; // Only once per attachment, not per alias.
    if (client) {
      s.subscribers.delete(client);
      if (!s.clients.delete(client) || s.clients.size) continue;
    } else {
      s.subscribers.clear();
      s.clients.clear();
    }
    // A failed detach doesn't establish that Chrome released the target.
    detach(s).catch(console.error);
  }
}
export function listening(client) {
  for (const s of sessions.values()) if (s.subscribers.has(client)) return true;
  return false;
}
export function onDetach(target, reason) {
  const s = sessions.get(key(target));
  if (s) forget(s, reason);
}
chrome.debugger.onEvent.addListener((source, method, params) => {
  const s = sessions.get(key(source));
  if (s?.subscribers.size) emit(s, { ...source, method, params });
});

let discovery;
function attach(target, targets) {
  const info = targets.find((t) => (target.tabId != null ? t.tabId === target.tabId : t.id === target.targetId));
  if (!info || info.url.startsWith(chrome.runtime.getURL(''))) throw Error('Target unavailable');
  // Chrome exposes two IDs for a tab, but allows only one attachment.
  const ids = [info.id, info.tabId].filter((id) => id != null);
  const s = { target, ids, clients: new Set(), subscribers: new Set() };
  s.ready = chrome.debugger.attach(target, '1.3').catch((err) => {
    forget(s);
    throw err;
  });
  for (const id of ids) sessions.set(id, s);
  return s;
}

export async function run({ method, params, tabId, targetId, sessionId }, client) {
  if (method === 'ping') return 'connected';
  if (method === 'debugger.getTargets') return chrome.debugger.getTargets();
  const [, space, name] = /^(tabs|windows)\.(.*)$/.exec(method) ?? [];
  if (space) {
    const api = chrome[space];
    if (!Object.hasOwn(api, name) || typeof api[name] !== 'function') throw Error(`Unknown ${space} method`);
    if (params !== undefined && !Array.isArray(params)) throw Error(`${space}.* takes a positional params array`);
    return api[name](...(params ?? []));
  }
  if (
    (tabId == null) === (targetId == null) ||
    (tabId != null ? !Number.isInteger(tabId) : typeof targetId !== 'string')
  )
    throw Error('Supply tabId or targetId');
  const target = tabId != null ? { tabId } : { targetId };
  const id = key(target);
  let s = sessions.get(id);
  if (s?.closing) {
    await s.closing;
    if (!client.active() || method === 'debugger.detach') return;
    s = sessions.get(id);
  }
  if (!s) {
    // A detach racing the first command must see its pending attachment.
    if (!discovery && method === 'debugger.detach') return;
    discovery ??= chrome.debugger.getTargets().finally(() => (discovery = undefined));
    const targets = await discovery;
    if (!client.active()) return;
    s = sessions.get(id);
    if (!s && method !== 'debugger.detach') s = attach(target, targets);
  }
  if (method === 'debugger.detach') return s && detach(s);
  const subscribe = method === 'debugger.events';
  s.clients.add(client);
  if (subscribe) s.subscribers.add(client);
  // Don't queue behind a pending reply: a paused evaluation may need a resume.
  await s.ready;
  if (!client.active()) return;
  if (sessions.get(id) !== s || s.closing) throw Error('Debugger detached');
  if (subscribe) return s.target;
  return chrome.debugger.sendCommand(sessionId ? { ...s.target, sessionId } : s.target, method, params ?? {});
}
