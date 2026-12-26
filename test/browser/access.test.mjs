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
    onConnect: event(),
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
  const send = (action, ms) => new Promise((resolve) => runtime.onMessage.fire({ action, ms }, popup, resolve));
  const start = () => import(`../../src/browser/extension/switch.js?worker=${++generation}`);
  await start();
  await runtime.onInstalled.fire({ reason: 'update' });
  return { stored, ports, runtime, local, attached, detached, popup, send, start };
}

const off = { status: 'off', until: 0 };
const create = { method: 'tabs.create', params: [{ url: 'https://example.org/' }] };

test('the toolbar shows the current deadline after the handshake and on renewal', async (t) => {
  const { ports, send } = await worker(t);
  async function check(label, color) {
    await setImmediate();
    const { setIcon, setTitle } = chrome.action;
    assert.equal(setTitle.mock.calls.at(-1).arguments[0].title, `Bitter Browser: ${label}`);
    const { path } = setIcon.mock.calls.at(-1).arguments[0];
    for (const n of [16, 24, 32, 48]) assert.equal(path[n], `icons/${color}-${n}.png`);
  }
  await check('Off', 'off');
  await send('on', -1);
  await check('Connecting…', 'off');
  await send('on', 5000);
  await check('Connecting…', 'off');
  await ports[0].onMessage.fire({ ready: 4 });
  await check(`On until ${new Date(15000).toLocaleTimeString()}`, 'on');
  const { until } = await send('on', 172800000);
  await check(`On until ${new Date(until).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'medium' })}`, 'on');
  const changes = chrome.action.setTitle.mock.callCount();
  t.mock.timers.tick(60000);
  assert.equal(chrome.action.setTitle.mock.callCount(), changes);
  await send('on', -1);
  await check('On until you turn it off', 'on');
  await send('on', 5000);
  assert.equal(ports.length, 1);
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

test('recording reports the time left after attachment, without extending access', async (t) => {
  const { send, ports } = await worker(t);
  await send('on', 15 * 60000);
  const [port] = ports;
  await port.onMessage.fire({ ready: 4 });
  t.mock.timers.tick(14 * 60000);
  chrome.debugger.attach = async () => t.mock.timers.tick(250);
  await port.request(subscribe);
  assert.deepEqual(port.replies.splice(0), [[1, { id: 1, result: { ...target, accessRemainingMs: 59750 } }]]);
  t.mock.timers.tick(90000);
  emit();
  assert.equal(port.closed, true);
  assert.deepEqual(port.replies, []);
  await setImmediate();
});

test('channels subscribe independently and share the attachment across grant renewal', async (t) => {
  const { send, ports, stored, attached, detached } = await worker(t);
  await send('on', 1000);
  const [port] = ports;
  await port.onMessage.fire({ ready: 4 });
  await port.request(subscribe);
  await port.request({ method: 'ping' }, 1, 2);
  emit();
  assert.deepEqual(port.replies.splice(0), [
    [1, { id: 1, result: { ...target, accessRemainingMs: 1000 } }],
    [2, { id: 1, result: 'connected' }],
    [1, paused],
  ]);
  await port.request(subscribe, 2, 2);
  assert.deepEqual(await send('on', 5000), { status: 'on', until: 15000 });
  t.mock.timers.tick(1000);
  assert.equal(stored.debugUntil, 15000);
  assert.equal(ports.length, 1);
  emit();
  assert.deepEqual(port.replies.splice(0), [
    [2, { id: 2, result: { ...target, accessRemainingMs: 1000 } }],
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
  assert.deepEqual(port.replies.splice(0), [[3, { id: 1, result: { ...target, accessRemainingMs: 4000 } }]]);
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
      [1, { id: 3, result: { ...target, accessRemainingMs: null } }],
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
    assert.equal(chrome.action.setTitle.mock.calls.at(-1).arguments[0].title, 'Bitter Browser: Off, but may turn back on');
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

test('Chrome Cancel revokes access even with a pending grant write', async (t) => {
  const { send, ports, stored, attached, local } = await worker(t);
  await send('on', -1);
  const [port] = ports;
  await port.onMessage.fire({ ready: 4 });
  await port.request(subscribe);
  const saving = Promise.withResolvers();
  const set = local.set;
  local.set = (obj) => obj.debugUntil ? saving.promise : set(obj);
  const pending = send('on', 5000);
  await setImmediate();
  chrome.debugger.onDetach.fire(target, 'canceled_by_user');
  assert.equal(port.closed, true);
  assert.equal(stored.debugUntil, 0);
  saving.reject(Error('write failed'));
  assert.deepEqual(await pending, off);
  await port.request(subscribe);
  assert.deepEqual(attached, [target]);
  assert.equal(ports.length, 1);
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

const uuid = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const agent = (n, labels) => ({ id: uuid(n), name: 'Pi', project: 'app', host: 'dev', session: 'abcdef01', ...labels });
function monitor({ runtime, popup }, sender = popup) {
  const port = {
    name: 'monitor', sender, onMessage: event(), onDisconnect: event(), states: [],
    postMessage(state) { this.states.push(state); },
    disconnect() { this.closed = true; },
    get last() { return this.states.at(-1); },
  };
  runtime.onConnect.fire(port);
  return port;
}
async function monitored(t) {
  const w = await worker(t);
  await w.send('on', -1);
  const [port] = w.ports;
  await port.onMessage.fire({ ready: 4, disconnect: true });
  return { ...w, port, view: () => monitor(w).last.clients };
}

test('the monitor groups connections by agent and keeps unknown clients apart', async (t) => {
  const { port, view, send } = await monitored(t);
  await port.request({ method: 'ping', client: agent(1) }, 1, 1);
  await port.request({ method: 'ping', client: agent(1, { name: 'Other' }) }, 1, 2);
  await port.request({ method: 'ping' }, 1, 3);
  await port.request({ method: 'ping', client: agent(2, { id: uuid(2).replace('-4', '-1') }) }, 1, 4);
  await port.request({ method: 'ping', client: agent(3) }, 2, 3); // Only the first request identifies a client.
  const clients = view();
  assert.deepEqual(clients.map(({ id, ...rest }) => rest), [
    { name: 'Pi', project: 'app', host: 'dev', session: 'abcdef01', run: '00000000' },
    ...Array(2).fill({ name: 'Unknown client', project: '', host: '', session: '', run: '' }),
  ].map((labels) => ({
    ...labels, captures: 0, inputs: 0, calls: 0, actions: 0, action: 'Idle', active: false, listening: false, at: 10000,
  })));
  assert.equal(new Set(clients.map((c) => c.id)).size, 3);
  assert.ok(!JSON.stringify(clients).includes(uuid(1)));
  await port.onMessage.fire([1]);
  assert.equal(view().length, 3);
  await port.onMessage.fire([2]);
  assert.equal(view().length, 2);
  await send('off');
});

test('the monitor cleans labels without failing requests', async (t) => {
  const { port, view, send } = await monitored(t);
  const cases = [
    ['  Pi  ', 'Pi'], ['雪'.repeat(70), '雪'.repeat(64)], ['🌐'.repeat(65), '🌐'.repeat(64)],
    ...['a\nb', 'a\u202eb', 'a/b', 'a\\b', 'a\ud83d', '   ', '', 7, null, {}, 'x'.repeat(1e6)].map((v) => [v, '']),
  ];
  for (const [i, [value]] of cases.entries())
    await port.request({ method: 'ping', client: agent(i, { name: value, project: value, host: value }) }, 1, i + 1);
  assert.deepEqual(view().map((c) => [c.name, c.project, c.host]), cases.map(([, v]) => [v || 'Unknown client', v, v]));
  for (const [i, client] of [null, [], 'x', 7, { id: {} }, { id: uuid(1) + '\n' }].entries())
    await port.request({ method: 'ping', client }, 1, 100 + i);
  assert.equal(view().length, cases.length + 6);
  for (const [i, session] of ['ABCDEF01', 'abcdef0', 'abcdef012', 'abcdef01\n', ['abcdef01'], 7, null].entries())
    await port.request({ method: 'ping', client: agent(200 + i, { session }) }, 1, 200 + i);
  assert.ok(view().slice(-7).every((c) => c.session === '' && c.run === '00000000'));
  assert.ok(port.replies.every(([, r]) => r.result === 'connected'));
  await send('off');
});

test('the monitor counts calls, keeps the running action and hides content', async (t) => {
  const { port, view, send } = await monitored(t);
  const { promise, resolve } = Promise.withResolvers();
  chrome.debugger.sendCommand = (_, method) => method === 'Page.captureScreenshot' ? promise : Promise.reject(Error('secret'));
  const shot = port.request({ ...target, method: 'Page.captureScreenshot', client: agent(1) });
  t.mock.timers.setTime(11000);
  await port.request({ ...target, method: 'Input.insertText', params: { text: 'secret' } }, 2);
  const [{ id, ...busy }] = view();
  assert.deepEqual(busy, {
    name: 'Pi', project: 'app', host: 'dev', session: 'abcdef01', run: '00000000',
    captures: 1, inputs: 1, calls: 0, actions: 2, action: 'Capturing page', active: true, listening: false, at: 11000,
  });
  t.mock.timers.setTime(12000);
  resolve({ data: 'secret' });
  await shot;
  assert.deepEqual(view(), [{ id, ...busy, active: false, at: 12000 }]);
  for (const [method, action] of Object.entries({
    'debugger.events': 'Listening', 'Input.dispatchKeyEvent': 'Keyboard input', 'Input.dispatchMouseEvent': 'Pointer input',
    'Input.setIgnoreInputEvents': 'Browser input', 'Runtime.evaluate': 'Browser action', 'Runtime.callFunctionOn': 'Browser action',
    'Runtime.getProperties': 'Reading browser data', 'DOM.getDocument': 'Reading browser data',
    'Storage.getCookies': 'Reading browser data', 'tabs.query': 'Reading browser data',
    'Page.navigate': 'Browser action', 'secret': 'Browser action', ['__proto__']: 'Browser action',
  })) {
    await port.request({ ...target, method }, 3);
    assert.equal(view()[0].action, action, method);
  }
  const [{ captures, inputs, calls, actions }] = view();
  assert.deepEqual({ captures, inputs, calls, actions }, { captures: 1, inputs: 4, calls: 10, actions: 15 });
  await send('off');
});

test('listening follows live subscriptions, not past requests', async (t) => {
  const w = await monitored(t);
  const { port, view } = w;
  const popup = monitor(w);
  const states = () => popup.last.clients.map((c) => c.listening);
  await port.request({ ...subscribe, client: agent(1) }, 1, 1);
  await port.request({ ...subscribe, client: agent(1) }, 1, 2);
  await port.request({ method: 'ping', client: agent(2) }, 1, 3);
  t.mock.timers.tick(5000);
  assert.deepEqual(states(), [true, false]);
  assert.equal(popup.last.clients[0].active, false);
  await port.onMessage.fire([1]);
  t.mock.timers.tick(100);
  assert.deepEqual(states(), [true, false]);
  await port.request({ ...target, method: 'debugger.detach' }, 2, 3);
  t.mock.timers.tick(100);
  assert.deepEqual(states(), [false, false]);
  await port.request(subscribe, 2, 2);
  t.mock.timers.tick(100);
  assert.deepEqual(states(), [true, false]);
  chrome.debugger.onDetach.fire(target, 'target_closed');
  t.mock.timers.tick(100);
  assert.deepEqual(states(), [false, false]);
  // The agent that asked for the detach may leave before Chrome finishes it.
  await port.request(subscribe, 3, 2);
  const detaching = Promise.withResolvers();
  chrome.debugger.detach = () => detaching.promise;
  const detach = port.request({ ...target, method: 'debugger.detach' }, 3, 3);
  await port.onMessage.fire([3]);
  t.mock.timers.tick(100);
  assert.deepEqual(states(), [true]);
  detaching.resolve();
  await detach;
  t.mock.timers.tick(100);
  assert.deepEqual(states(), [false]);
  assert.equal(view().length, 1);
  await w.send('off');
});

test('closing one connection clears only its own calls in flight', async (t) => {
  const { port, view, send } = await monitored(t);
  const pending = [Promise.withResolvers(), Promise.withResolvers()];
  chrome.debugger.sendCommand = (_, method) => pending[method === 'Page.captureScreenshot' ? 0 : 1].promise;
  const shot = port.request({ ...target, method: 'Page.captureScreenshot', client: agent(1) }, 1, 1);
  const input = port.request({ ...target, method: 'Input.insertText', client: agent(1) }, 1, 2);
  const state = () => view().map((c) => [c.action, c.active, c.actions, c.at]);
  assert.deepEqual(state(), [['Keyboard input', true, 2, 10000]]);
  t.mock.timers.setTime(11000);
  await port.onMessage.fire([2]);
  assert.deepEqual(state(), [['Capturing page', true, 2, 11000]]);
  t.mock.timers.setTime(12000);
  pending[0].resolve({});
  await shot;
  assert.deepEqual(state(), [['Capturing page', false, 2, 12000]]);
  // A late result from the closed connection isn't new activity.
  t.mock.timers.setTime(13000);
  pending[1].resolve({});
  await input;
  assert.deepEqual(state(), [['Capturing page', false, 2, 12000]]);
  await send('off');
});

test('Disconnect closes every connection of one agent and nothing else', async (t) => {
  const w = await monitored(t);
  const { port, attached, detached } = w;
  const other = { tabId: 8 };
  chrome.debugger.getTargets = async () => [target, other].map((t) => ({ ...t, url: 'https://example.org/' }));
  await port.request({ ...subscribe, client: agent(1) }, 1, 1);
  await port.request({ ...other, method: 'debugger.events', client: agent(1) }, 1, 2);
  await port.request({ ...subscribe, client: agent(2) }, 1, 3);
  const pending = Promise.withResolvers();
  chrome.debugger.sendCommand = t.mock.fn(() => pending.promise);
  const command = port.request({ ...target, method: 'Runtime.evaluate' }, 2, 1);
  const popup = monitor(w);
  const [first, second] = popup.last.clients;
  port.replies.length = 0;
  popup.onMessage.fire({ disconnect: first.id });
  assert.deepEqual(port.replies.splice(0), [[1], [2]]);
  assert.deepEqual(popup.last.clients, [second]);
  await setImmediate();
  assert.deepEqual(detached, [other]);
  // Requests already in the pipe and late replies go nowhere.
  await port.request({ ...create, client: agent(1) }, 3, 1);
  pending.resolve({});
  await command;
  assert.equal(chrome.tabs.create.mock.callCount(), 0);
  emit();
  assert.deepEqual(port.replies.splice(0), [[3, paused]]);
  await port.onMessage.fire([1]);
  await port.onMessage.fire([2]);
  // The same agent may reconnect. The old button must not reach it.
  await port.request({ method: 'ping', client: agent(1) }, 1, 4);
  for (const id of [first.id, uuid(1), undefined]) popup.onMessage.fire({ disconnect: id });
  popup.onMessage.fire(null);
  assert.equal(popup.last.clients.length, 2);
  assert.notEqual(popup.last.clients[1].id, first.id);
  assert.deepEqual(port.replies, [[4, { id: 1, result: 'connected' }]]);
  assert.deepEqual(attached, [target, other]);
  assert.deepEqual(await w.send('get'), { status: 'on', until: -1 });
  await w.send('off');
});

test('the monitor coalesces updates, only while a popup is open', async (t) => {
  const w = await monitored(t);
  const { port } = w;
  const popup = monitor(w);
  assert.deepEqual(popup.last, { on: true, canDisconnect: true, clients: [] });
  for (let i = 1; i <= 150; i++) await port.request({ ...create, client: agent(i) }, 1, i);
  assert.equal(popup.states.length, 1);
  t.mock.timers.tick(100);
  assert.equal(popup.states.length, 2);
  assert.deepEqual([popup.last.clients.length, popup.last.clients[149].actions], [150, 1]);
  t.mock.timers.tick(5000);
  assert.equal(popup.states.length, 2);
  for (let i = 1; i <= 150; i++) await port.onMessage.fire([i]);
  t.mock.timers.tick(100);
  assert.deepEqual(popup.last.clients, []);
  popup.onDisconnect.fire();
  await port.request({ method: 'ping' });
  t.mock.timers.tick(100);
  assert.equal(popup.states.length, 3);
  await w.send('off');
});

test('access ending empties the monitor, and only the popup can open it', async (t) => {
  const w = await monitored(t);
  await w.port.request({ method: 'ping', client: agent(1) });
  for (const sender of [{ ...w.popup, tab: { id: 7 } }, { ...w.popup, id: 'other' }, { ...w.popup, url: 'https://example.org/' }]) {
    const denied = monitor(w, sender);
    assert.equal(denied.closed, true);
    assert.deepEqual(denied.states, []);
  }
  const popup = monitor(w);
  const [{ id }] = popup.last.clients;
  await w.send('on', 1000); // Renewal keeps connected agents.
  assert.equal(monitor(w).last.clients[0].id, id);
  t.mock.timers.tick(1000);
  t.mock.timers.tick(100);
  assert.deepEqual([popup.last.on, popup.last.clients], [false, []]);
  popup.onMessage.fire({ disconnect: id });
  await w.send('on', -1);
  // A helper without the disconnect frame would crash on it.
  await w.ports[1].onMessage.fire({ ready: 4 });
  await w.ports[1].request({ method: 'ping', client: agent(1) });
  t.mock.timers.tick(100);
  assert.equal(popup.last.canDisconnect, false);
  popup.onMessage.fire({ disconnect: popup.last.clients[0].id });
  assert.equal(popup.last.clients.length, 1);
  assert.equal(w.ports[1].replies.length, 1);
  await w.send('off');
});
