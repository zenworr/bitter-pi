import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { setImmediate } from 'node:timers/promises';

const event = () => ({
  addListener(fn) {
    this.fire = fn;
  },
});
// Only switch.js is cache-busted; debugger.js registers these listeners once.
const debuggerEvents = { onEvent: event(), onDetach: event() };
let generation = 0;

// Run the worker and debugger bridge together, mocking only browser APIs.
async function worker(t) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 10000 });
  t.after(() => delete global.chrome);
  const stored = {};
  const ports = [];
  const attached = [],
    detached = [];
  const runtime = {
    id: 'fixture',
    getURL: (path) => `chrome-extension://fixture/${path}`,
    onStartup: event(),
    onInstalled: event(),
    onMessage: event(),
    connectNative() {
      const port = {
        onMessage: event(),
        onDisconnect: event(),
        replies: [],
        postMessage(msg) {
          this.replies.push(msg);
        },
        disconnect() {
          this.closed = true;
        },
        request(request, id = 1, channel = 1) {
          return this.onMessage.fire([channel, { id, ...request }]);
        },
      };
      ports.push(port);
      return port;
    },
  };
  const local = {
    get: async () => ({ ...stored }),
    set: async (obj) => Object.assign(stored, obj),
    remove: async (key) => delete stored[key],
  };
  global.chrome = {
    runtime,
    storage: { local },
    action: { setIcon: t.mock.fn(), setTitle: t.mock.fn() },
    tabs: { create: t.mock.fn(async ({ url }) => ({ id: 7, url })) },
    debugger: {
      ...debuggerEvents,
      getTargets: async () => [{ tabId: 7, url: 'https://example.org/' }],
      attach: async (target) => attached.push(target),
      detach: async (target) => detached.push(target),
    },
  };
  const popup = { id: runtime.id, url: runtime.getURL('popup.html') };
  const send = (action, ms, until) => new Promise((resolve) => runtime.onMessage.fire({ action, ms, until }, popup, resolve));
  const start = () => import(`../../src/browser/extension/switch.js?worker=${++generation}`);
  await start();
  await runtime.onInstalled.fire({ reason: 'update' });
  return { stored, ports, runtime, local, attached, detached, popup, send, start };
}

const off = { status: 'off', until: 0 };
const create = { method: 'tabs.create', params: [{ url: 'https://example.org/' }] };

test('the toolbar shows green only after the handshake, with a text alternative', async (t) => {
  const { ports, send } = await worker(t);
  async function check(label, color) {
    await setImmediate();
    const { setIcon, setTitle } = chrome.action;
    assert.equal(setTitle.mock.calls.at(-1).arguments[0].title, `Bitter Browser: ${label}`);
    const { path } = setIcon.mock.calls.at(-1).arguments[0];
    for (const n of [16, 24, 32, 48]) assert.equal(path[n], `icons/${color}-${n}.png`);
  }
  await check('Off', 'off');
  await send('on', 5000);
  await check('Connecting…', 'off');
  await ports[0].onMessage.fire({ ready: 4 });
  await check('On', 'on');
  t.mock.timers.tick(5000);
  await check('Off', 'off');
});

test('deadlines survive restarts and sleep', async (t) => {
  const { stored, ports, runtime, send, start } = await worker(t);
  assert.deepEqual(await send('get'), off);
  assert.equal(ports.length, 0);
  assert.equal(stored.debugUntil, 0);
  assert.deepEqual(await send('on', 5000), { status: 'connecting', until: 15000 });
  await ports[0].onMessage.fire({ ready: 4 });
  assert.deepEqual(await send('get'), { status: 'on', until: 15000 });
  await ports[0].request({ method: 'ping' });
  assert.deepEqual(ports[0].replies, [[1, { id: 1, result: 'connected' }]]);

  t.mock.timers.reset();
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 14000 });
  await start();
  await runtime.onStartup.fire();
  await runtime.onInstalled.fire({ reason: 'update' });
  assert.equal(ports.length, 2);
  assert.equal((await send('get')).until, 15000);
  await ports[1].onMessage.fire({ ready: 4 });
  t.mock.timers.setTime(16000);
  await ports[1].request(create);
  assert.equal(chrome.tabs.create.mock.callCount(), 0);
  assert.deepEqual(ports[1].replies, []);
  assert.equal(ports[1].closed, true);
  assert.equal(stored.debugUntil, 0);
  await send('on', 1000);
  t.mock.timers.tick(1000);
  assert.equal(ports[2].closed, true);
  assert.deepEqual(await send('get'), off);
  await send('on', -1);
  await ports[3].onMessage.fire({ ready: 4 });
  t.mock.timers.tick(86400000);
  assert.deepEqual(await send('get'), { status: 'on', until: -1 });
  await send('off');
  await start();
  assert.deepEqual(await send('get'), off);
  assert.equal(ports.length, 4);
});

test('only the toolbar popup can grant access, not a tab or a socket request', async (t) => {
  const { runtime, popup, send, ports, stored } = await worker(t);
  const grant = { action: 'on', ms: -1 };
  const denied = (sender) => assert.equal(runtime.onMessage.fire(grant, sender, assert.fail), undefined);
  denied({ ...popup, url: 'https://example.org/' });
  denied({ ...popup, id: 'other' });
  await send('on', 5000);
  const [port] = ports;
  await port.onMessage.fire({ ready: 4 });
  await port.request({ method: 'tabs.create', params: [{ url: popup.url }] });
  const tab = port.replies[0][1].result;
  assert.deepEqual(tab, { id: 7, url: popup.url });
  denied({ ...popup, tab });
  await port.request({ method: 'on', ...grant }, 2);
  assert.ok(port.replies[1][1].error.message);
  assert.equal(stored.debugUntil, 15000);
  assert.equal((await send('get')).until, 15000);
  await send('off');
  denied({ ...popup, tab });
  await port.request({ method: 'on', ...grant }, 2);
  assert.equal(port.replies.length, 2);
  assert.deepEqual(await send('get'), off);
  assert.equal(ports.length, 1);
});

const target = { tabId: 7 };
const subscribe = { ...target, method: 'debugger.events' };
const paused = { ...target, method: 'Debugger.paused', params: { reason: 'other' } };
const emit = () => chrome.debugger.onEvent.fire(target, paused.method, paused.params);

test('channels subscribe independently and share the attachment across grant renewal', async (t) => {
  const { send, ports, stored, attached, detached } = await worker(t);
  await send('on', 1000);
  const [port] = ports;
  await port.onMessage.fire({ ready: 4 });
  await port.request(subscribe);
  await port.request({ method: 'ping' }, 1, 2);
  emit();
  assert.deepEqual(port.replies.splice(0), [
    [1, { id: 1, result: target }],
    [2, { id: 1, result: 'connected' }],
    [1, paused],
  ]);
  await port.request(subscribe, 2, 2);
  assert.deepEqual(await send('renew', 5000, 11000), { status: 'on', until: 15000 });
  t.mock.timers.tick(1000);
  assert.equal(stored.debugUntil, 15000);
  assert.equal(ports.length, 1);
  emit();
  assert.deepEqual(port.replies.splice(0), [
    [2, { id: 2, result: target }],
    [1, paused],
    [2, paused],
  ]);
  await port.onMessage.fire([1]);
  emit();
  assert.deepEqual(port.replies.splice(0), [[2, paused]]);
  assert.deepEqual(attached, [target]);
  assert.deepEqual(detached, []);
  await port.onMessage.fire([2]);
  await port.request(subscribe, 1, 3);
  assert.deepEqual(port.replies.splice(0), [[3, { id: 1, result: target }]]);
  assert.deepEqual(attached, [target, target]);
  assert.deepEqual(detached, [target]);
  t.mock.timers.setTime(15000);
  emit();
  assert.deepEqual(port.replies, []);
  assert.deepEqual(await send('get'), off);
  await setImmediate();
  assert.deepEqual(detached, [target, target]);
});

test('closing a channel during discovery cancels attachment and dispatch', async (t) => {
  const { send, ports, attached } = await worker(t);
  await send('on', -1);
  const [port] = ports;
  await port.onMessage.fire({ ready: 4 });
  const discovery = Promise.withResolvers();
  const targets = await chrome.debugger.getTargets();
  chrome.debugger.getTargets = t.mock.fn(() => discovery.promise);
  chrome.debugger.sendCommand = t.mock.fn();
  const pending = port.request({ ...target, method: 'Runtime.enable' });
  assert.equal(chrome.debugger.getTargets.mock.callCount(), 1);
  await port.onMessage.fire([1]);
  discovery.resolve(targets);
  await pending;
  assert.deepEqual(attached, []);
  assert.equal(chrome.debugger.sendCommand.mock.callCount(), 0);
  assert.deepEqual(port.replies, []);
  await send('off');
});

for (const reason of ['Off', 'native disconnect']) {
  test(`${reason} detaches the debugger and drops pending replies across regrant`, async (t) => {
    const { send, ports, stored, attached, detached } = await worker(t);
    await send('on', -1);
    const [port] = ports;
    await port.onMessage.fire({ ready: 4 });
    await port.request(subscribe, 3);
    emit();
    assert.deepEqual(port.replies.splice(0), [
      [1, { id: 3, result: target }],
      [1, paused],
    ]);
    const started = Promise.withResolvers();
    const pending = Promise.withResolvers();
    chrome.debugger.sendCommand = (target, method) => {
      started.resolve({ target, method });
      return pending.promise;
    };
    const command = port.request({ tabId: 7, method: 'Runtime.enable' });
    assert.deepEqual(await started.promise, { target: { tabId: 7 }, method: 'Runtime.enable' });
    assert.deepEqual(attached, [{ tabId: 7 }]);
    assert.deepEqual(detached, []);
    const tab = Promise.withResolvers();
    chrome.tabs.create = () => tab.promise;
    const opening = port.request(create, 2);
    if (reason === 'Off') {
      assert.deepEqual(await send('off'), off);
      emit();
      assert.equal(port.closed, true);
    } else {
      port.onDisconnect.fire();
      emit();
      assert.deepEqual(await send('get'), { status: 'error', until: 0 });
    }
    await setImmediate();
    assert.deepEqual(detached, attached);
    assert.equal(stored.debugUntil, 0);
    await send('on', 5000);
    await ports[1].onMessage.fire({ ready: 4 });
    port.onDisconnect.fire();
    emit();
    tab.reject(Error('Cancelled'));
    pending.resolve({});
    await Promise.all([command, opening]);
    assert.deepEqual(port.replies, []);
    assert.deepEqual(ports[1].replies, []);
    assert.deepEqual(await send('get'), { status: 'on', until: 15000 });
    await send('off');
  });
}

test('a delayed grant cannot undo Off; old native handshakes fail closed', async (t) => {
  const { send, ports, stored, local } = await worker(t);
  const saved = Promise.withResolvers();
  local.set = (obj) => {
    Object.assign(stored, obj);
    if (obj.debugUntil) return saved.promise;
  };
  const delayed = send('on', -1);
  await send('off');
  saved.resolve();
  assert.deepEqual(await delayed, off);
  assert.equal(ports.length, 0);
  assert.equal(stored.debugUntil, 0);
  for (const ready of [3, 2, true, undefined]) {
    await send('on', -1);
    const port = ports.at(-1);
    if (ready) await port.onMessage.fire({ ready });
    else await port.request(create);
    assert.equal(port.closed, true);
    assert.deepEqual(await send('get'), { status: 'error', until: 0 });
    assert.equal(stored.debugUntil, 0);
  }
});

test('Off closes the port before storage settles and removal survives restart', async (t) => {
  const { send, ports, local, stored, start, detached } = await worker(t);
  await send('on', -1);
  const [port] = ports;
  await port.onMessage.fire({ ready: 4 });
  await port.request(subscribe);
  const clear = Promise.withResolvers();
  const set = local.set;
  local.set = () => clear.promise;
  const stopping = send('off');
  await setImmediate();
  assert.equal(port.closed, true);
  assert.deepEqual(detached, [target]);
  clear.reject(Error('write failed'));
  assert.deepEqual(await stopping, off);
  assert.equal(Object.hasOwn(stored, 'debugUntil'), false);
  local.set = set;
  await start();
  assert.deepEqual(await send('get'), off);
  assert.equal(ports.length, 1);
});

for (const reason of ['Off', 'native disconnect']) {
  test(`${reason} warns when neither clear persists and a restart can reconnect`, async (t) => {
    const { send, ports, local, runtime, start, stored } = await worker(t);
    await send('on', -1);
    const [port] = ports;
    await port.onMessage.fire({ ready: 4 });
    runtime.sendMessage = t.mock.fn(async () => {
      throw Error('popup closed');
    });
    local.set = local.remove = async () => {
      throw Error('storage unavailable');
    };
    const warning = { status: 'unsaved', until: 0 };
    if (reason === 'Off') assert.deepEqual(await send('off'), warning);
    else port.onDisconnect.fire();
    await setImmediate();
    assert.equal(port.closed, true);
    await port.request(create);
    assert.equal(chrome.tabs.create.mock.callCount(), 0);
    assert.deepEqual(await send('get'), warning);
    assert.equal(chrome.action.setTitle.mock.calls.at(-1).arguments[0].title, 'Bitter Browser: Off — setting not saved');
    assert.deepEqual(runtime.sendMessage.mock.calls[0].arguments, [{ action: 'unsaved' }]);
    assert.equal(stored.debugUntil, -1);
    await start();
    assert.deepEqual(await send('get'), { status: 'connecting', until: -1 });
  });
}

test('a delayed clear failure cannot remove a newer grant', async (t) => {
  const { send, ports, local, stored } = await worker(t);
  await send('on', -1);
  const clear = Promise.withResolvers();
  const set = local.set;
  local.set = (obj) => (obj.debugUntil ? set(obj) : clear.promise);
  ports[0].onDisconnect.fire();
  assert.equal(ports[0].closed, true);
  await send('on', 5000);
  await ports[1].onMessage.fire({ ready: 4 });
  clear.reject(Error('write failed'));
  await setImmediate();
  assert.equal(stored.debugUntil, 15000);
  assert.deepEqual(await send('get'), { status: 'on', until: 15000 });
});

test('Chrome Cancel revokes access and a stale popup cannot renew it', async (t) => {
  const { send, ports, stored, attached, local } = await worker(t);
  await send('on', -1);
  const [port] = ports;
  await port.onMessage.fire({ ready: 4 });
  await port.request(subscribe);
  const saving = Promise.withResolvers();
  const set = local.set;
  local.set = (obj) => obj.debugUntil ? saving.promise : set(obj);
  const renewal = send('renew', 5000, -1);
  await setImmediate();
  chrome.debugger.onDetach.fire(target, 'canceled_by_user');
  assert.equal(port.closed, true);
  assert.equal(stored.debugUntil, 0);
  saving.reject(Error('write failed'));
  assert.deepEqual(await renewal, off);
  assert.deepEqual(await send('renew', 5000, -1), off);
  await port.request(subscribe);
  assert.deepEqual(attached, [target]);
  assert.equal(ports.length, 1);
});

test('renewal requires the same unexpired grant, even after sleep', async (t) => {
  const { send, ports, stored } = await worker(t);
  await send('on', 5000);
  await ports[0].onMessage.fire({ ready: 4 });
  assert.deepEqual(await send('renew', -1, 12000), { status: 'on', until: 15000 });
  t.mock.timers.setTime(15000);
  assert.deepEqual(await send('renew', -1, 15000), off);
  assert.equal(stored.debugUntil, 0);
});

test('a renewal cannot revive a grant that expired while saving', async t => {
  const { send, ports, local, stored } = await worker(t);
  await send('on', 5000);
  await ports[0].onMessage.fire({ ready: 4 });
  const writing = Promise.withResolvers();
  const set = local.set;
  local.set = (obj) => obj.debugUntil ? writing.promise : set(obj);
  const renewal = send('renew', -1, 15000);
  await setImmediate();
  t.mock.timers.setTime(15000);
  writing.resolve();
  assert.deepEqual(await renewal, off);
  assert.equal(stored.debugUntil, 0);
  assert.equal(ports[0].closed, true);
});

test('a rejected grant only affects its own revision and reports storage failure', async (t) => {
  const { send, ports, local, stored } = await worker(t);
  const set = local.set;
  const write = Promise.withResolvers();
  local.set = (obj) => obj.debugUntil === -1 ? write.promise : set(obj);
  const pending = send('on', -1);
  await send('off');
  await send('on', 5000);
  await ports[0].onMessage.fire({ ready: 4 });
  write.reject(Error('write failed'));
  assert.deepEqual(await pending, { status: 'on', until: 15000 });
  assert.equal(stored.debugUntil, 15000);
  assert.equal(ports[0].closed, undefined);
  await send('off');
  assert.deepEqual(await send('on', -1), { status: 'saveError', until: 0 });
  assert.equal(stored.debugUntil, 0);
  assert.equal(ports.length, 1);
});
