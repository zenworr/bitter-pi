import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import fs, { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { Type } from 'typebox';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { crc32, deflateSync } from 'node:zlib';
import * as ai from '@earendil-works/pi-ai';

const root = resolve(import.meta.dirname, '../..');
const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
const view = { source: 42, geometry: 'g1', logical: [20, 40, 100, 200], pixels: [1, 1], frame: [1200, 900] };
const disconnected = 'Computer disconnected. Requests may have taken effect. The user may have disconnected this agent or switched access off.';
const nodes = Array.from({ length: 5000 }, (_, i) => ({ ref: [':1.2', `/n/${i}`], parent: i ? [':1.2', '/n/0'] : null, name: 'intermediate' }));
const focused = { method: 'atspi.event', params: { event: 'object:state-changed:focused', ref: [':1.2', '/n/1'], detail1: 1, detail2: 0, data: 0 } };

// A peer on a private socket. It never touches a desktop.
async function peer(t, answer) {
  const cwd = mkdtempSync(resolve(tmpdir(), 'bc-'));
  const path = `${cwd}/socket`;
  const connections = [], requests = [];
  const server = createServer(socket => {
    const connection = connections.push(socket) - 1;
    socket.on('error', () => {});
    if (!answer) return socket.destroy();
    createInterface({ input: socket }).on('line', text => {
      const request = JSON.parse(text);
      requests.push({ ...request, connection });
      const send = message => socket.write(JSON.stringify(message) + '\n');
      answer(request, { send, reply: result => send({ id: request.id, result }), socket });
    });
  });
  server.listen(path);
  await once(server, 'listening');
  t.after(() => {
    for (const socket of connections) socket.destroy();
    server.close();
    rmSync(cwd, { recursive: true, force: true });
  });
  return { cwd, path, server, connections, requests };
}

function desktop({ id, method }, { send, reply }) {
  if (method === 'capture') reply({ data: PNG, mimeType: 'image/png', view });
  else if (method === 'atspi.tree') reply(nodes);
  else if (method === 'input') reply({ submitted: 1 });
  else if (method === 'atspi.subscribe') { send(focused); reply({ events: ['object:state-changed:focused'] }); }
  else send({ id, error: { message: 'Index out of range', name: 'org.example.Error' } });
}

for (const [mode, flags] of [
  ['direct', []],
  ['nested', ['--tools', '+codemode']],
]) test(`Pi: Computer ${mode}`, async t => {
  const { cwd, path, connections, requests } = await peer(t, desktop);
  const run = promisify(execFile)(process.execPath, [
    resolve(root, 'node_modules/.bin/pi'), '--offline', '--no-session', '--no-mcp', '-ns', '-np', '-nc', '-ne',
    ...['builtin:codemode', resolve(root, 'extensions/browser.ts'), resolve(root, 'extensions/computer.ts'),
      resolve(import.meta.dirname, 'faux.ts')].flatMap(path => ['-e', path]),
    ...flags, '--provider', 'faux', '--model', 'faux-1', '-p', 'fixture',
  ], {
    cwd, timeout: 20000,
    env: {
      HOME: cwd, XDG_RUNTIME_DIR: cwd, TMPDIR: cwd, PI_CODING_AGENT_DIR: `${cwd}/agent`, PI_OFFLINE: '1',
      TEST_COMPUTER_MODE: mode, PATH: process.env.PATH, BITTER_COMPUTER_SOCKET: path,
    },
  });
  run.child.stdin.end();
  await run;
  const { messages, files, used } = JSON.parse(readFileSync(`${cwd}/result.json`));
  const results = messages.filter(m => m.role === 'toolResult');
  assert.deepEqual(results.filter(r => r.isError), []);
  const { toolsAdded } = messages[0];
  assert.equal(toolsAdded.some(tool => tool.name === 'computer'), mode === 'direct');
  assert(!JSON.stringify(messages).includes('intermediate'));
  assert(results.flatMap(r => r.content).some(b => b.type === 'image' && b.data === PNG));
  assert.equal(new Set(used.map(e => e.sessionId)).size, 1);
  assert(used[0].sessionId);
  assert.deepEqual(Object.keys(used[0]).sort(), ['action', 'outcome', 'sessionId']);
  const events = used.map(e => `${e.action} ${e.outcome}`);
  const firstReply = JSON.parse(results[0].content.at(-1).text);
  const [docs, schema] = mode === 'nested' ? firstReply : [[JSON.stringify(toolsAdded.find(tool => tool.name === 'computer'))], firstReply];
  assert.equal(docs.length, mode === 'nested' ? 2 : 1);
  for (const doc of docs) {
    for (const key of ['schema', 'protocol', 'capabilities', 'capture.sources', 'view.pixels', 'submitted', 'timeoutMs']) assert(doc.includes(key), key);
  }
  const reference = resolve(root, 'src/computer/reference');
  assert.deepEqual(schema, { protocol: `${reference}/protocol.md`, accessibility: { 'at-spi2': `${reference}/atspi`, ax: `${reference}/ax.md` }, socket: path });
  const protocol = readFileSync(schema.protocol, 'utf8');
  for (const key of ['## capture', '## input', '### Platform codes', 'atspi.tree', 'ax.tree']) assert(protocol.includes(key), key);
  if (mode === 'nested') {
    // Browser and Computer each add their own line.
    assert.match(toolsAdded.find(tool => tool.name === 'codemode').description, /tools\.browser[^]*tools\.computer/);
    assert.deepEqual(firstReply.slice(2),
      [5000, 1, 'Index out of range {"name":"org.example.Error"}']);
    assert.deepEqual(requests.find(r => r.method === 'input').params.view, view);
    assert.equal(connections.length, 2);
    assert.deepEqual(events.sort(), ['accessibility error', 'accessibility ok', 'capture ok', 'input ok', 'schema ok']);
    return;
  }
  assert.equal(connections.length, 1);
  assert.deepEqual(events, ['schema ok', 'capture ok', 'capture ok', 'accessibility ok', 'subscribe ok']);
  const [, shot, saved, tree, subscription] = results.map(r => JSON.parse(r.content.at(-1).text));
  assert.deepEqual(shot, { view });
  assert.deepEqual(saved.view, view);
  assert.equal(files[saved.path], PNG);
  assert.match(saved.path, /\.png$/);
  const lines = path => Buffer.from(files[path], 'base64').toString().trim().split('\n').map(line => JSON.parse(line));
  assert.deepEqual(lines(tree.path), nodes);
  assert.deepEqual(lines(subscription.path), [focused]);
  for (const file of Object.keys(files)) assert(!existsSync(file), file);
});

async function fixtureWithComputer(t, answer) {
  const fixture = await peer(t, answer);
  for (const [key, value] of Object.entries({ BITTER_COMPUTER_SOCKET: fixture.path, XDG_CACHE_HOME: fixture.cwd })) {
    const old = process.env[key];
    process.env[key] = value;
    t.after(() => { if (old === undefined) delete process.env[key]; else process.env[key] = old; });
  }
  const { default: computer } = await import(`../../src/computer/index.ts?${encodeURIComponent(fixture.path)}`);
  return { ...fixture, computer };
}

async function client(t, answer) {
  const fixture = await fixtureWithComputer(t, answer);
  const { computer } = fixture;
  const hooks = {}, used = [];
  let tool;
  computer({
    on(name, fn) { hooks[name] = fn; }, registerCommand() {}, registerTool(definition) { tool = definition; },
    events: { emit: (_, event) => used.push(`${event.action} ${event.outcome}`) },
  });
  const run = new AbortController();
  hooks.agent_start({}, { signal: run.signal });
  t.after(() => hooks.agent_settled());
  const ctx = { sessionManager: { getSessionId: () => 's' } };
  const call = (method, args = {}, signal = run.signal, id = 'a') =>
    tool.execute(id, { method, ...args }, signal, undefined, ctx).then(r => r.structuredContent);
  return { ...fixture, call, run, used, hooks };
}

test('loading and schema open no connection', async t => {
  const { call, connections, cwd } = await client(t, desktop);
  await call('schema');
  assert.equal(connections.length, 0);
  assert.deepEqual(readdirSync(cwd), ['socket']);
});

test('an input timeout closes only the input connection and never replays', { timeout: 10000 }, async t => {
  const received = Promise.withResolvers();
  let release;
  const { call, connections, requests, used } = await client(t, (request, { reply }) => {
    if (request.method === 'atspi.tree') release = () => reply(['tree']);
    else if (request.method === 'ping') reply('connected');
    else if (request.params.events.length === 2) reply({ submitted: 2 });
    else if (request.params.events.length === 3) received.resolve();
  });
  const tree = call('atspi.tree');
  await call('ping');
  // Exercise timeout after delivery, even if opening the socket takes longer than 50 ms.
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const slow = call('input', { params: { events: [1] }, timeoutMs: 50 });
  const queued = call('input', { params: { events: [1, 2, 3] } });
  const failures = Promise.all([
    assert.rejects(slow, { name: 'TimeoutError', message: 'No reply within 50 ms. Pi closed the agent’s mouse and keyboard connection. Some input may have been delivered or may still reach the desktop.' }),
    assert.rejects(queued, { message: 'Pi closed the agent’s mouse and keyboard connection. Some input may have been delivered or may still reach the desktop.' }),
  ]);
  await received.promise;
  const closed = once(connections[1], 'close');
  t.mock.timers.tick(50);
  await Promise.all([failures, closed]);
  assert.deepEqual(await call('input', { params: { events: [1, 2] } }), { submitted: 2 });
  release();
  assert.deepEqual(await tree, ['tree']);
  assert.equal(connections.length, 3);
  assert.deepEqual(requests.filter(r => r.method === 'input').map(r => [r.connection, r.params.events.length]), [[1, 1], [1, 3], [2, 2]]);
  assert.deepEqual(used, ['ping ok', 'input timeout', 'input error', 'input ok', 'accessibility ok']);
});

test('cancelling one input call closes its connection but keeps other work', async t => {
  const { call, connections, used } = await client(t, (request, { reply }) => { if (request.method === 'ping') reply('connected'); });
  await call('ping');
  const cancel = new AbortController();
  // Another listener on the signal must not suppress cancellation.
  cancel.signal.addEventListener('abort', e => e.stopImmediatePropagation());
  const input = call('input', { params: { events: [] }, timeoutMs: 0 }, cancel.signal);
  while (connections.length < 2) await new Promise(setImmediate);
  const closed = once(connections[1], 'close');
  cancel.abort();
  await assert.rejects(input, { name: 'AbortError', cause: cancel.signal.reason,
    message: 'This operation was aborted. Requests may have taken effect.' });
  await closed;
  assert.equal(await call('ping'), 'connected');
  assert.equal(connections.length, 2);
  assert.deepEqual(used, ['ping ok', 'input cancelled', 'ping ok']);
});

test('macOS accessibility names use the same connection, events file and activity kinds', async t => {
  const line = { method: 'ax.event', params: { notification: 'AXFocusedUIElementChanged', ref: 'a:1' } };
  const { call, connections, used } = await client(t, ({ id, method }, { send, reply }) => {
    if (method === 'AXUIElementPerformAction') send({ id, error: {
      message: 'kAXErrorCannotComplete (-25204)', code: -25204, name: 'kAXErrorCannotComplete', uncertain: true } });
    else if (method === 'ax.subscribe') { reply({ notifications: ['AXFocusedUIElementChanged'] }); send(line); }
    else reply([]);
  });
  const { path, notifications } = await call('ax.subscribe', { params: { ref: 'a:1' } });
  assert.deepEqual(notifications, ['AXFocusedUIElementChanged']);
  await call('AXUIElementCopyActionNames');
  await call('ax.tree');
  await call('axe');
  // An action that may have run must say so in the error text, the only part a model sees.
  await assert.rejects(call('AXUIElementPerformAction', { params: { ref: 'a:1', args: ['AXPress'] } }), {
    message: 'kAXErrorCannotComplete (-25204) {"code":-25204,"name":"kAXErrorCannotComplete","uncertain":true}' });
  assert.deepEqual(JSON.parse(readFileSync(path)), line);
  assert.equal(connections.length, 1);
  assert.deepEqual(used, ['subscribe ok', 'accessibility ok', 'accessibility ok', 'unknown ok', 'accessibility error']);
});

for (const [method, timeout] of [['capture', true], ['atspi.tree', false], ['ax.tree', false]])
  test(`${method} ${timeout ? 'timeout' : 'abort'} sends cancel without interrupting a shared action`, async t => {
    const received = Promise.withResolvers();
    const action = method === 'ax.tree' ? 'AXUIElementPerformAction' : 'org.a11y.atspi.Action.DoAction';
    let finish;
    const { call, requests, connections } = await client(t, (request, { send, reply }) => {
      if (request.method === action) finish = () => reply(true);
      else if (request.method === method) received.resolve();
      else if (request.method === 'cancel') {
        if (timeout) { // Older helpers reject cancel and still return the original result.
          send({ id: request.id, error: { message: 'Unknown method: cancel' } });
          send({ id: request.params.id, result: 'late' });
        } else reply(true);
      } else if (request.method === 'ping') { finish(); reply('connected'); }
    });
    const pending = call(action);
    const controller = new AbortController();
    const stopped = assert.rejects(call(method, { timeoutMs: timeout ? 50 : 0 }, controller.signal),
      { name: timeout ? 'TimeoutError' : 'AbortError' });
    await received.promise;
    if (!timeout) controller.abort();
    await stopped;
    assert.equal(await call('ping'), 'connected');
    assert.equal(await pending, true);
    assert.equal(connections.length, 1);
    assert.equal(requests[0].client.name, 'Pi');
    assert.deepEqual(requests, [
      { connection: 0, id: 1, method: action, client: requests[0].client },
      { connection: 0, id: 2, method },
      { connection: 0, id: 3, method: 'cancel', params: { id: 2 } },
      { connection: 0, id: 4, method: 'ping' },
    ]);
  });

test('cancel is reserved and never sent for native calls', async t => {
  const { call, requests } = await client(t, ({ method }, { reply }) => {
    if (method === 'ping' || method === 'cancel') reply(null);
  });
  const controller = new AbortController();
  const methods = ['org.a11y.atspi.Action.DoAction', 'AXUIElementPerformAction'];
  const pending = methods.map(method => assert.rejects(call(method, {}, controller.signal), { name: 'AbortError' }));
  await assert.rejects(call('cancel', { params: { id: 1 } }), /reserved/);
  controller.abort();
  await Promise.all(pending);
  await call('ping');
  assert.deepEqual(requests.map(r => r.method), [...methods, 'ping']);
});

test('a late reply to a timed-out read is ignored', async t => {
  let late;
  const { call, connections } = await client(t, (request, { reply }) => {
    if (request.method === 'org.a11y.atspi.Text.GetText') late = () => reply('late');
    else { late(); reply('connected'); }
  });
  await assert.rejects(call('org.a11y.atspi.Text.GetText', { timeoutMs: 50, file: true }), {
    name: 'TimeoutError', message: 'No reply within 50 ms. The request may still take effect.',
  });
  assert.equal(await call('ping'), 'connected');
  assert.equal(connections.length, 1);
});

test('aborting the run closes both connections and deletes files before other tools settle', async t => {
  const { call, connections, run, cwd } = await client(t, desktop);
  const { path } = await call('atspi.subscribe', { params: { events: [] } });
  await call('input', { params: { events: [] } });
  assert.equal(statSync(path).mode & 0o777, 0o400);
  const closed = Promise.all(connections.map(socket => once(socket, 'close')));
  run.abort();
  assert.deepEqual(readdirSync(`${cwd}/bitter-pi`), []);
  await closed;
  await assert.rejects(call('ping'), { name: 'AbortError' });
  assert.equal(connections.length, 2);
});

test('a reply racing with cancellation leaves no files', async t => {
  for (const method of ['capture', 'atspi.subscribe']) {
    const { call, run, cwd } = await client(t, desktop);
    const { signal } = new AbortController();
    // Removing the listener is the last step before the tool resumes with its reply.
    signal.removeEventListener = () => run.abort();
    await assert.rejects(call(method, { file: true }, signal), { message: 'The agent’s run ended. Requests may have taken effect.' });
    assert.deepEqual(existsSync(`${cwd}/bitter-pi`) ? readdirSync(`${cwd}/bitter-pi`) : [], []);
  }
});

test('a subscription error keeps the original evidence and its live log without replay', async t => {
  const event = { method: 'ax.event', params: { notification: 'a', ref: 'a:1' } };
  const fields = { code: -25204, notifications: ['a'], errors: { b: 'kAXErrorCannotComplete (-25204)' },
    unconfirmed: ['b'], notAttempted: ['c'] };
  const { call, requests, hooks, used } = await client(t, ({ id, params }, { send, reply }) => {
    send(event);
    if (params.notifications.includes('b')) send({ id, error: { message: 'AX deadline', ...fields } });
    else reply({ notifications: params.notifications });
  });
  const subscribe = notifications => call('ax.subscribe', { params: { ref: 'a:1', notifications } });
  let path;
  await assert.rejects(subscribe(['a', 'b', 'c']), e => {
    const [message, file] = e.message.split('\nEvent log: ');
    assert.equal(message, 'AX deadline ' + JSON.stringify(fields));
    path = file;
    assert.deepEqual(JSON.parse(readFileSync(path)), event);
    return true;
  });
  assert.equal((await subscribe(['c'])).path, path);
  assert.deepEqual(requests.map(r => [r.connection, r.params.notifications]), [[0, ['a', 'b', 'c']], [0, ['c']]]);
  assert.deepEqual(used, ['subscribe error', 'subscribe ok']);
  assert.equal(readFileSync(path, 'utf8'), (JSON.stringify(event) + '\n').repeat(2));
  hooks.agent_settled();
  assert(!existsSync(path));
});

test('a subscription timeout exposes later events but a run abort leaves no path', async t => {
  let late;
  const { call, run, used } = await client(t, ({ method }, { send, reply }) => {
    if (method === 'ping') { late(); reply('connected'); }
    else if (!late) late = () => send(focused);
    else run.abort();
  });
  let path;
  await assert.rejects(call('atspi.subscribe', { timeoutMs: 50 }), e => {
    assert.equal(e.name, 'TimeoutError');
    assert.match(e.message, /may still take effect/);
    path = e.message.split('\nEvent log: ')[1];
    return true;
  });
  await call('ping');
  assert.deepEqual(JSON.parse(readFileSync(path)), focused);
  await assert.rejects(call('atspi.subscribe'), e => !e.message.includes(path));
  assert(!existsSync(path));
  assert.deepEqual(used, ['subscribe timeout', 'ping ok', 'subscribe cancelled']);
});

test('fragmented UTF-8 events stay in order and a break is recorded', async t => {
  const event = { method: 'atspi.event', params: { event: 'object:text-changed:insert', data: '🌐雪' } };
  let socket;
  const { call } = await client(t, (request, peer) => {
    if (request.method === 'ping') { socket.write(bytes.subarray(cut)); peer.reply('connected'); }
    else if (request.method === 'atspi.subscribe') { socket = peer.socket; peer.reply({ events: [] }); socket.write(bytes.subarray(0, cut)); }
  });
  const bytes = Buffer.from((JSON.stringify(event) + '\n').repeat(3000));
  const cut = bytes.lastIndexOf('🌐') + 2;
  const { path } = await call('atspi.subscribe', { params: { events: [] } });
  await call('ping');
  assert.equal(readFileSync(path, 'utf8'), bytes.toString());
  const lost = call('org.a11y.atspi.Text.GetText');
  socket.end('{"id":3,"result":"partial');
  await assert.rejects(lost, { message: disconnected });
  assert.equal(readFileSync(path, 'utf8'), bytes.toString() + '{"method":"disconnect"}\n');
});

test('complete events survive a malformed frame in the same read before disconnect', async t => {
  const events = JSON.stringify(focused) + '\n{ "method": "ax.event", "params": {"ref":"雪"} }\n';
  for (const [frame, error] of [['not json', SyntaxError], ['{"error":{"message":"Expected an id"}}', /Expected an id/]]) {
    const { call, run, connections } = await client(t, ({ method }, { reply, socket }) => {
      if (method === 'atspi.subscribe') reply({ events: [] });
      else socket.end(events + frame + '\n');
    });
    const { path } = await call('atspi.subscribe');
    const closed = once(connections[0], 'close');
    await assert.rejects(call('ping'), error);
    await closed;
    assert.equal(readFileSync(path, 'utf8'), events + '{"method":"disconnect"}\n');
    run.abort();
    assert(!existsSync(path));
  }
});

test('partial delivery and malformed replies reach the caller', async t => {
  const { call, connections } = await client(t, (request, { send, socket }) => {
    if (request.method === 'input') send({ id: request.id, error: { message: 'Portal failed', submitted: 3, uncertain: true } });
    else if (request.method === 'ping') send({ error: { message: 'Expected an id' } });
    else socket.write('not json\n');
  });
  await assert.rejects(call('input', { params: { events: [] } }), { message: 'Portal failed {"submitted":3,"uncertain":true}' });
  await assert.rejects(call('ping'), { message: 'Expected an id' });
  await assert.rejects(call('capabilities'), SyntaxError);
  assert.equal(connections.length, 3);
});

test('an unavailable helper is distinguished from a lost request', async t => {
  const { call, path, used } = await client(t, desktop);
  rmSync(path);
  await assert.rejects(call('input', { params: { events: [] } }), {
    message: 'Can’t connect to Bitter Computer (ENOENT). On the desktop, open Bitter Computer and check that Desktop access is switched on. ' +
      'If it isn’t installed, run /computer in Pi for setup steps. If Pi runs on another computer, check that bitter-pi connect is still running on the desktop.',
  });
  assert.deepEqual(used, ['input error']);
});

const lost = e => e.message === disconnected || (e.message.startsWith(disconnected) && /EPIPE|ECONNRESET/.test(e.message));

test('a peer that accepts and closes, as SSH does while access is off, points to the switch', async t => {
  const { call, connections } = await client(t, null);
  for (const method of ['ping', 'input', 'ping']) {
    await assert.rejects(call(method), lost);
  }
  assert.equal(connections.length, 3);
});

test('a large input batch crosses the socket intact exactly once', async t => {
  const { call, requests } = await client(t, desktop);
  const params = { events: [{ type: 'text', text: '雪'.repeat(400000) }] };
  assert.deepEqual(await call('input', { params }), { submitted: 1 });
  assert.equal(requests.length, 1);
  assert.deepEqual(requests[0].params, params);
});

test('file results preserve native tuples and empty arrays; only trees use JSONL', async t => {
  const { call } = await client(t, ({ method }, { reply }) => reply(method === 'org.a11y.atspi.Component.GetPosition' ? [10, 42] : []));
  for (const [method, expected] of [['org.a11y.atspi.Component.GetPosition', [10, 42]], ['ax.applications', []]]) {
    const { path } = await call(method, { file: true });
    assert.match(path, /\.json$/);
    assert.deepEqual(JSON.parse(readFileSync(path, 'utf8')), expected);
  }
  const { path } = await call('ax.tree', { file: true });
  assert.match(path, /\.jsonl$/);
  assert.equal(readFileSync(path, 'utf8'), '');
});

test('disposing an SDK session during a call keeps the tool error', async t => {
  const { path, cwd, connections } = await peer(t, () => {});
  const sdk = await import('@earendil-works/pi-coding-agent');
  const old = process.env.BITTER_COMPUTER_SOCKET;
  process.env.BITTER_COMPUTER_SOCKET = path;
  t.after(() => { if (old === undefined) delete process.env.BITTER_COMPUTER_SOCKET; else process.env.BITTER_COMPUTER_SOCKET = old; });
  const { default: computer } = await import('../../src/computer/index.ts?disposal');
  let tool, api, ctx;
  const settingsManager = sdk.SettingsManager.inMemory();
  const resourceLoader = new sdk.DefaultResourceLoader({
    cwd, agentDir: cwd, settingsManager, noExtensions: true, noSkills: true, noThemes: true, noContextFiles: true, noPromptTemplates: true,
    extensionFactories: [pi => {
      api = pi;
      pi.on('session_start', (_, context) => { ctx = context; });
      computer(new Proxy(pi, { get: (target, key) => key === 'registerTool'
        ? definition => { tool = definition; target.registerTool(definition); } : target[key] }));
    }],
  });
  await resourceLoader.reload();
  assert.deepEqual(resourceLoader.getExtensions().errors, []);
  const { session } = await sdk.createAgentSession({ cwd, agentDir: cwd, settingsManager, resourceLoader, sessionManager: sdk.SessionManager.inMemory(cwd) });
  await session.bindExtensions({});
  const failed = assert.rejects(tool.execute('a', { method: 'capabilities' }, undefined, undefined, ctx), { message: 'The agent’s run ended. Requests may have taken effect.' });
  while (!connections.length) await new Promise(setImmediate);
  session.dispose();
  assert.throws(() => api.events.emit('fixture', {}), /stale|dispos/i);
  await failed;
});

// A real SDK session: Pi's hooks, image normalization and saved results, with a scripted provider.
async function sdkSession(t, answer, responses, extensions = []) {
  const fixture = await fixtureWithComputer(t, answer);
  const { cwd, computer } = fixture;
  const sdk = await import('@earendil-works/pi-coding-agent');
  const faux = ai.fauxProvider({ models: [{ id: 'offline', input: ['text', 'image'], contextWindow: 200000 }] });
  faux.setResponses(responses);
  const modelRuntime = await sdk.ModelRuntime.create({ credentials: new ai.InMemoryCredentialStore(),
    modelsPath: null, modelsStorePath: `${cwd}/catalog`, refreshOnCreate: false });
  modelRuntime.registerNativeProvider(faux.provider);
  const settingsManager = sdk.SettingsManager.inMemory({ cacheWarming: 'off', retry: { enabled: false }, compaction: { enabled: false } });
  const resourceLoader = new sdk.DefaultResourceLoader({
    cwd, agentDir: cwd, settingsManager, noExtensions: true, noSkills: true, noThemes: true, noContextFiles: true, noPromptTemplates: true,
    extensionFactories: [computer, ...extensions],
  });
  await resourceLoader.reload();
  assert.deepEqual(resourceLoader.getExtensions().errors, []);
  const sessionManager = sdk.SessionManager.inMemory(cwd);
  const { session: agent } = await sdk.createAgentSession({ cwd, agentDir: cwd, modelRuntime, model: faux.getModel(),
    noTools: 'builtin', settingsManager, resourceLoader, sessionManager });
  t.after(() => agent.dispose());
  await agent.bindExtensions({});
  const results = () => sessionManager.getEntries().map(e => e.message).filter(m => m?.role === 'toolResult');
  return { ...fixture, agent, results };
}
const toolUse = (name, args) => ai.fauxAssistantMessage(ai.fauxToolCall(name, args), { stopReason: 'toolUse' });

for (const method of ['input', 'org.a11y.atspi.Action.DoAction'])
  test(`aborting after the peer receives ${method} saves an uncertain result`, { timeout: 10000 }, async t => {
    const received = Promise.withResolvers();
    const { agent, requests, results } = await sdkSession(t, received.resolve,
      [toolUse('computer', { method, params: { events: [] } })]);
    const run = agent.prompt('fixture');
    await received.promise;
    await agent.abort();
    await run;
    assert.deepEqual(results().map(r => [r.isError, r.content]),
      [[true, [{ type: 'text', text: 'The agent’s run ended. Requests may have taken effect.' }]]]);
    assert.equal(requests.length, 1);
  });

test('coordinates from a preview Pi resized reach the edge of the original view', { timeout: 20000 }, async t => {
  const [W, H] = [3456, 2234];
  const chunk = (type, data) => {
    const body = Buffer.concat([Buffer.from(type), data]), size = Buffer.alloc(4), sum = Buffer.alloc(4);
    size.writeUInt32BE(data.length);
    sum.writeUInt32BE(crc32(body));
    return Buffer.concat([size, body, sum]);
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(W, 0);
  header.writeUInt32BE(H, 4);
  header[8] = 8; // 8-bit grayscale
  const png = Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), chunk('IHDR', header),
    chunk('IDAT', deflateSync(Buffer.alloc((W + 1) * H))), chunk('IEND', Buffer.alloc(0))]).toString('base64');
  const original = { ...view, pixels: [W, H], frame: [W, H] };
  const { agent, requests, results } = await sdkSession(t, ({ method }, { reply }) =>
    reply(method === 'capture' ? { data: png, mimeType: 'image/png', view: original } : { submitted: 1 }), [
    toolUse('computer', { method: 'capture' }),
    ({ messages }) => {
      // Exactly what the provider receives: the preview, Pi's note, then the original view.
      const { content } = messages.at(-1);
      const [image, note, text] = content;
      assert.deepEqual(content.map(b => b.type), ['image', 'text', 'text']);
      assert.notEqual(image.data, png);
      const [, ow, oh, w, h] = note.text.match(/original (\d+)x(\d+), displayed at (\d+)x(\d+)/).map(Number);
      const { view } = JSON.parse(text.text);
      assert.deepEqual([[ow, oh], view], [[W, H], original]);
      assert(w < W && h < H);
      assert.equal(image.mimeType, 'image/png');
      const preview = Buffer.from(image.data, 'base64');
      assert.deepEqual([preview.readUInt32BE(16), preview.readUInt32BE(20)], [w, h]);
      // Match the helpers' pixel-center convention on each axis.
      const last = (size, preview) => (preview - 0.5) * size / preview - 0.5;
      return toolUse('computer', { method: 'input', params: { view, events: [
        { type: 'move', x: last(view.pixels[0], w), y: last(view.pixels[1], h) }] } });
    },
    ai.fauxAssistantMessage('Done'),
  ]);
  await agent.prompt('fixture');
  assert.deepEqual(results().map(r => r.isError), [false, false]);
  const { view: sent, events: [{ x, y }] } = requests.find(r => r.method === 'input').params;
  assert.deepEqual(sent, original);
  // The helpers accept 0 to W - 1 and 0 to H - 1.
  assert(x > W - 2 && x <= W - 1 && y > H - 2 && y <= H - 1, `${x}, ${y}`);
  const { params } = agent.agent.state.tools.find(tool => tool.name === 'computer').parameters.properties;
  assert.match(params.description, /absolute moves require the capture’s view alongside events/i);
  assert.match(params.description, /zero-based in view\.pixels, not a resized preview/);
});

for (const stage of ['abort', 'settlement', 'next run'])
  test(`a nested Computer call with a fresh signal cannot outlive its run: ${stage}`, { timeout: 10000 }, async t => {
    const entered = Promise.withResolvers(), release = Promise.withResolvers();
    let nested;
    const { agent, cwd, connections, requests } = await sdkSession(t, desktop,
      [toolUse('parent', {}), ai.fauxAssistantMessage('Done'), ai.fauxAssistantMessage('Done')], [pi => {
        pi.registerTool({
          name: 'parent', label: 'Parent', description: 'Parent', parameters: Type.Object({}),
          async execute(_id, _args, _signal, _update, ctx) {
            nested = ctx.executeTool('computer', { method: stage === 'abort' ? 'input' : 'atspi.subscribe' },
              { signal: new AbortController().signal });
            await entered.promise;
            if (stage === 'abort') await nested;
            return { content: [{ type: 'text', text: 'done' }], details: {} };
          },
        });
        pi.on('tool_call', async (e, ctx) => {
          if (e.toolName !== 'computer') return;
          entered.resolve();
          if (stage === 'abort') ctx.abort();
          else await release.promise;
        });
        pi.on('agent_start', async () => {
          if (nested) { release.resolve(); await nested; }
        });
      }]);
    await agent.prompt('fixture');
    if (stage === 'next run') await agent.prompt('next');
    else release.resolve();
    const result = await nested;
    assert.deepEqual([requests.length, connections.length], [0, 0]);
    assert.equal(result.isError, true);
    assert.deepEqual(existsSync(`${cwd}/bitter-pi`) ? readdirSync(`${cwd}/bitter-pi`) : [], []);
  });

test('failed connections do not add disconnects before the first subscription', async t => {
  const { call, server, path } = await client(t, desktop);
  server.close();
  await once(server, 'close');
  await assert.rejects(call('atspi.subscribe'), /ENOENT/);
  await assert.rejects(call('ping'), /ENOENT/);
  server.listen(path);
  await once(server, 'listening');
  const log = await call('atspi.subscribe');
  assert.deepEqual(JSON.parse(readFileSync(log.path)), focused);
});

test('a failed save keeps the submitted count or view, omits large results and never replays', async t => {
  const { call, requests, cwd } = await client(t, desktop);
  fs.writeFileSync(`${cwd}/bitter-pi`, ''); // Nothing can be saved below a file.
  for (const [method, text] of [
    ['input', 'Result: {"submitted":1} '],
    ['capture', `Result: ${JSON.stringify({ mimeType: 'image/png', view })} `],
    ['atspi.tree', 'The result was too large to include. '],
  ]) await assert.rejects(call(method, { file: true }), e =>
    e.message.startsWith('The request returned a result, but Pi couldn’t save it. ' + text) &&
    /ENOTDIR|EEXIST/.test(e.message) && e.message.length < 1000);
  assert.deepEqual(requests.map(r => r.method), ['input', 'capture', 'atspi.tree']);
});

function failEventWrites(t) {
  const { writeFileSync } = fs;
  const fail = t.mock.method(fs, 'writeFileSync', (fd, data, options) => {
    if (typeof fd === 'number' && String(data).includes('"method"')) throw Error('ENOSPC: fixture');
    return writeFileSync(fd, data, options);
  });
  syncBuiltinESMExports();
  return () => { fail.mock.restore(); syncBuiltinESMExports(); };
}

for (const pending of [false, true])
  test(`a failed event and disconnect write cannot silently join logs (pending: ${pending})`, async t => {
    const { call, connections } = await client(t, (request, peer) => {
      if (request.method === 'ax.tree') peer.send(focused);
      else desktop(request, peer);
    });
    const first = await call('atspi.subscribe');
    const restore = failEventWrites(t);
    try {
      const closed = once(connections[0], 'close');
      if (pending) await assert.rejects(call('ax.tree'), /ENOSPC/);
      else connections[0].write(JSON.stringify(focused) + '\n');
      await closed;
    } finally {
      restore();
    }
    await call('input');
    await assert.rejects(call('atspi.subscribe'), e => /Subscription not sent.*ENOSPC/.test(e.message) && e.message.endsWith(first.path));
    const next = await call('atspi.subscribe');
    assert.notEqual(first.path, next.path);
    for (const { path } of [first, next]) assert.deepEqual(JSON.parse(readFileSync(path)), focused);
  });

test('independent cancellation distinguishes an unsent call from a submitted action', async t => {
  const received = Promise.withResolvers();
  const { call, requests, used } = await client(t, received.resolve);
  const cancel = new AbortController();
  const result = call('AXUIElementPerformAction', {}, cancel.signal);
  await received.promise;
  const cause = Error('Stopped by parent');
  cancel.abort(cause);
  await assert.rejects(result, { name: 'AbortError', cause, message: 'Stopped by parent. Requests may have taken effect.' });
  await assert.rejects(call('input', {}, cancel.signal), e => e === cause);
  assert.equal(requests.length, 1);
  assert.deepEqual(used, ['accessibility cancelled', 'input cancelled']);
});

test('concurrent subscription replies share their failed log; a pending action remains uncertain', async t => {
  const replies = [];
  const { call } = await client(t, ({ method, id }, { socket }) => {
    if (method === 'atspi.subscribe') replies.push({ id, result: { events: [] } });
    else if (method === 'ax.subscribe') replies.push({ id, error: { message: 'AX failed', code: -25200 } });
    else socket.write([...replies, focused].map(row => JSON.stringify(row) + '\n').join(''));
  });
  const restore = failEventWrites(t);
  try {
    await Promise.all([
      assert.rejects(call('atspi.subscribe'), /Subscription reply: {"events":\[\]}\n.*event log is incomplete.*ENOSPC.*\nEvent log:/),
      assert.rejects(call('atspi.subscribe'), /Subscription reply: {"events":\[\]}\n.*event log is incomplete.*ENOSPC.*\nEvent log:/),
      assert.rejects(call('ax.subscribe'), /AX failed {"code":-25200}\n.*event log is incomplete.*ENOSPC.*\nEvent log:/),
      assert.rejects(call('org.a11y.atspi.Action.DoAction'), /Requests may have taken effect.*ENOSPC/),
    ]);
  } finally { restore(); }
});

test('a break after receiving an action keeps both pending requests uncertain without replay', async t => {
  const { call, requests } = await client(t, (_, { socket }) => socket.destroy());
  await Promise.all([
    assert.rejects(call('AXUIElementPerformAction'), lost),
    assert.rejects(call('ax.tree', { params: { data: 'x'.repeat(1024 * 1024) } }), lost),
  ]);
  assert.deepEqual(requests.map(r => r.method), ['AXUIElementPerformAction']);
});
