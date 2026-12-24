import { strict as assert } from 'node:assert';
import { test } from 'node:test';

const tab = { tabId: 7 };
const page = { targetId: 'page' };
const subscribe = { ...tab, method: 'debugger.events' };
const targets = [{ ...tab, id: 'page', url: 'https://example.org/' }];

async function fixture(t) {
  const attached = [];
  const detached = [];
  const api = {
    onEvent: { addListener: (fn) => (api.event = fn) },
    getTargets: async () => targets,
    attach: async (target) => attached.push(target),
    detach: async (target) => detached.push(target),
    sendCommand: async (...args) => args,
  };
  t.after(() => delete global.chrome);
  global.chrome = {
    runtime: { getURL: (path) => `chrome-extension://fixture/${path}` },
    tabs: { move: async (...args) => args },
    windows: { get: async (...args) => args, getAll: async () => [] },
    debugger: api,
  };
  const { run, disconnect, listening, onDetach } = await import(`../../src/browser/extension/debugger.js?${encodeURIComponent(t.name)}`);
  function client() {
    const events = [];
    let active = true;
    const channel = { active: () => active, post: (event) => events.push(event) };
    return {
      events,
      listening: () => listening(channel),
      send: (request) => run(request, channel),
      close() {
        active = false;
        disconnect(channel);
      },
    };
  }
  return { ...client(), client, disconnect, onDetach, api, attached, detached };
}

test('arbitrary debugger commands preserve child sessions and nested parameters', async (t) => {
  const { send, attached } = await fixture(t);
  const target = { targetId: 'page', sessionId: 'child' };
  const method = 'Fixture.newCommand';
  const params = { args: [{ value: { method: 'inner', params: [false, 0, null] } }] };
  assert.deepEqual(await send({ ...target, method, params }), [target, method, params]);
  assert.deepEqual(attached, [{ targetId: 'page' }]);
});

test('a tab and its target ID address the same debugger', async (t) => {
  const { send, attached, detached } = await fixture(t);
  const use = (target) => send({ ...target, method: 'Runtime.enable' });
  const [a, b] = await Promise.all([use(tab), use(page)]);
  assert.deepEqual(a, b);
  assert.equal(attached.length, 1);
  await send({ ...page, method: 'debugger.detach' });
  assert.deepEqual(detached, attached);
  await use(tab);
  assert.equal(attached.length, 2);
});

test('target discovery and positional tabs and windows calls need no attachment', async (t) => {
  const { send, attached } = await fixture(t);
  assert.deepEqual(await send({ method: 'debugger.getTargets' }), targets);
  const params = [[7, 8], { index: -1 }];
  assert.deepEqual(await send({ method: 'tabs.move', params }), params);
  await assert.rejects(send({ method: 'tabs.move', params: {} }), /array/);
  const window = [3, { populate: true }];
  assert.deepEqual(await send({ method: 'windows.get', params: window }), window);
  assert.deepEqual(await send({ method: 'windows.getAll' }), []);
  await assert.rejects(send({ method: 'windows.get', params: {} }), /array/);
  for (const method of ['tabs.constructor', 'windows.toString', 'windows.get.extra']) {
    await assert.rejects(send({ method }), /Unknown/);
  }
  assert.deepEqual(attached, []);
});

test('raw Chrome calls cannot bypass debugger tracking', async (t) => {
  const { send, attached } = await fixture(t);
  await assert.rejects(send({ method: 'debugger.attach', params: [tab, '1.3'] }));
  await assert.rejects(send({ method: 'runtime.getURL', params: ['popup.html'] }));
  assert.deepEqual(attached, []);
});

test('concurrent commands share an attachment without blocking resume', async (t) => {
  const { send, api, attached, detached } = await fixture(t);
  const paused = Promise.withResolvers();
  api.sendCommand = async (_, method) => {
    if (method === 'Runtime.evaluate') return paused.promise;
    if (method === 'Debugger.resume') paused.resolve(42);
  };
  const result = send({ ...tab, method: 'Runtime.evaluate' });
  await send({ ...tab, method: 'Debugger.resume' });
  assert.equal(await result, 42);
  await send({ ...tab, method: 'Runtime.enable' });
  assert.deepEqual(attached, [tab]);
  assert.deepEqual(detached, []);
});

test('events stream live without replay, truncation or a count limit', async (t) => {
  const { send, events, api } = await fixture(t);
  await send({ ...tab, method: 'Runtime.enable' });
  const source = { ...page, sessionId: 'child' };
  const emit = (i) => api.event(source, 'Fixture.tick', { i });
  emit(-1);
  assert.deepEqual(await send(subscribe), tab);
  assert.deepEqual(events, []);
  const params = { data: 'x'.repeat(5 * 1024 * 1024) };
  api.event(source, 'Fixture.large', params);
  assert.deepEqual(events.shift(), { ...source, method: 'Fixture.large', params });
  for (let i = 0; i < 5000; i++) {
    emit(i);
    assert.deepEqual(events[i], { ...source, method: 'Fixture.tick', params: { i } });
  }
  assert.equal(events.length, 5000);
});

test('aliased subscribers share an attachment but disconnect independently', async (t) => {
  const { send, close, events, client, api, attached, detached } = await fixture(t);
  const other = client();
  assert.deepEqual(await send(subscribe), tab);
  const alias = { ...page, method: 'debugger.events' };
  assert.deepEqual(await send(alias), tab);
  assert.deepEqual(await other.send(alias), tab);
  api.event({ tabId: 8 }, 'Fixture.unrelated', {});
  api.event(tab, 'Debugger.paused', {});
  assert.deepEqual(events, [{ ...tab, method: 'Debugger.paused', params: {} }]);
  assert.deepEqual(other.events, events);
  close();
  api.event(page, 'Debugger.resumed', {});
  await other.send({ ...page, method: 'debugger.detach' });
  assert.equal(events.length, 1);
  assert.deepEqual(other.events.slice(1), [
    { ...page, method: 'Debugger.resumed', params: {} },
    { ...tab, method: 'debugger.onDetach', params: { reason: 'detached' } },
  ]);
  assert.deepEqual(attached, [tab]);
  assert.deepEqual(detached, [tab]);
});

test('listening tracks each client’s live subscription', async (t) => {
  const { send, close, client, api, onDetach, listening } = await fixture(t);
  const other = client();
  const state = () => [listening(), other.listening()];
  await send(subscribe);
  await other.send({ ...page, method: 'Runtime.enable' });
  assert.deepEqual(state(), [true, false]);
  await other.send({ ...page, method: 'debugger.events' });
  close();
  assert.deepEqual(state(), [false, true]);
  onDetach(tab, 'target_closed');
  assert.deepEqual(state(), [false, false]);
  api.attach = async () => { throw Error('Target unavailable'); };
  await assert.rejects(other.send(subscribe), /unavailable/);
  assert.deepEqual(state(), [false, false]);
});

test('Chrome onDetach notifies listeners and clears both aliases and subscriptions', async (t) => {
  const { send, events, api, attached, onDetach } = await fixture(t);
  await send({ ...page, method: 'debugger.events' });
  onDetach(tab, 'target_closed');
  await send({ ...page, method: 'Runtime.enable' });
  await send({ ...tab, method: 'Debugger.enable' });
  api.event(tab, 'Debugger.paused', {});
  assert.deepEqual(attached, [page, page]);
  assert.deepEqual(events, [{ ...page, method: 'debugger.onDetach', params: { reason: 'target_closed' } }]);
});

test('closing during discovery prevents a late attachment', async (t) => {
  const { send, close, api, attached } = await fixture(t);
  const discovery = Promise.withResolvers();
  api.getTargets = () => discovery.promise;
  const pending = send(subscribe);
  close();
  discovery.resolve(targets);
  await pending;
  assert.deepEqual(attached, []);
});

test('closing during attach cancels only the closed client’s command and subscription', async (t) => {
  const { send, close, events, client, api, detached } = await fixture(t);
  const other = client();
  const attaching = Promise.withResolvers();
  const finish = Promise.withResolvers();
  api.attach = () => {
    attaching.resolve();
    return finish.promise;
  };
  api.sendCommand = t.mock.fn();
  const pending = send(subscribe);
  await attaching.promise;
  const command = send({ ...page, method: 'Runtime.enable' });
  const live = other.send(subscribe);
  close();
  finish.resolve();
  await Promise.all([pending, command, live]);
  api.event(tab, 'Debugger.paused', {});
  assert.deepEqual(events, []);
  assert.equal(other.events.length, 1);
  assert.equal(api.sendCommand.mock.callCount(), 0);
  assert.deepEqual(detached, []);
});

test('a command-only client keeps the debugger until the last user disconnects', async (t) => {
  const { send, close, client, detached } = await fixture(t);
  const other = client();
  await send(subscribe);
  await other.send({ ...page, method: 'Runtime.enable' });
  close();
  assert.deepEqual(detached, []);
  other.close();
  await new Promise(setImmediate);
  assert.deepEqual(detached, [tab]);
});

test('detach during discovery cancels pending dispatch through either ID', async (t) => {
  const { send, api, detached } = await fixture(t);
  const discovery = Promise.withResolvers();
  api.getTargets = () => discovery.promise;
  api.sendCommand = t.mock.fn();
  const pending = send({ ...tab, method: 'Runtime.enable' });
  const closing = send({ ...page, method: 'debugger.detach' });
  discovery.resolve(targets);
  await assert.rejects(pending, /detach/i);
  await closing;
  assert.equal(api.sendCommand.mock.callCount(), 0);
  assert.deepEqual(detached, [tab]);
});

test('switching off during attach releases the late attachment without sending', async (t) => {
  const { send, api, disconnect, detached } = await fixture(t);
  const attaching = Promise.withResolvers();
  const finish = Promise.withResolvers();
  api.attach = () => {
    attaching.resolve();
    return finish.promise;
  };
  api.sendCommand = t.mock.fn();
  const pending = send({ ...tab, method: 'Runtime.enable' });
  await attaching.promise;
  disconnect();
  finish.resolve();
  await assert.rejects(pending, /detach/i);
  assert.equal(api.sendCommand.mock.callCount(), 0);
  assert.deepEqual(detached, [tab]);
});

test('failed attachment rejects both aliases without reporting a detach', async (t) => {
  const { api, send, client, events } = await fixture(t);
  const other = client();
  api.attach = async () => { throw Error('Target unavailable'); };
  await Promise.all([
    assert.rejects(send(subscribe), /unavailable/),
    assert.rejects(other.send({ ...page, method: 'debugger.events' }), /unavailable/),
  ]);
  assert.deepEqual([...events, ...other.events], []);
});

test('failed explicit detach preserves the subscription and can be retried through either alias', async (t) => {
  const { api, send, events, attached } = await fixture(t);
  await send(subscribe);
  const detach = api.detach;
  const result = Promise.withResolvers();
  api.detach = () => result.promise;
  const tick = (i) => api.event(tab, 'Fixture.tick', { i });
  tick(1);
  const pending = send({ ...page, method: 'debugger.detach' });
  await Promise.resolve();
  tick(2);
  result.reject(Error('Detach failed'));
  await assert.rejects(pending, /Detach failed/);
  tick(3);
  assert.deepEqual(events.map((e) => e.params.i), [1, 2, 3]);
  api.detach = detach;
  await send({ ...tab, method: 'debugger.detach' });
  assert.equal(events.at(-1).method, 'debugger.onDetach');
  assert.equal(attached.length, 1);
});

test('commands preserve subscriptions without subscribing other users', async (t) => {
  const { send, events, client, api } = await fixture(t);
  const other = client();
  await send(subscribe);
  const command = { ...page, method: 'Runtime.enable' };
  await send(command);
  await other.send(command);
  api.event(tab, 'Fixture.tick', {});
  assert.deepEqual(events, [{ ...tab, method: 'Fixture.tick', params: {} }]);
  assert.deepEqual(other.events, []);
});

for (const reason of ['last client', 'Off']) {
  test(`${reason} detach failure keeps aliases but releases old subscribers`, async (t) => {
    const { api, send, close, disconnect, client, events, attached } = await fixture(t);
    const error = Error('Detach failed');
    const report = t.mock.method(console, 'error', () => {});
    await send(subscribe);
    api.detach = async () => { throw error; };
    if (reason === 'Off') disconnect();
    else close();
    await new Promise(setImmediate);
    const next = client();
    assert.deepEqual(await next.send({ ...page, method: 'debugger.events' }), tab);
    assert.deepEqual(attached, [tab]);
    api.event(tab, 'Fixture.tick', {});
    assert.deepEqual(events, []);
    assert.equal(next.events.length, 1);
    assert.deepEqual(report.mock.calls.map((c) => c.arguments), [[error]]);
  });
}
