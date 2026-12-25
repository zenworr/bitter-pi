import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { test } from 'node:test';
import { Type } from 'typebox';
import { fauxAssistantMessage as reply, fauxProvider, fauxToolCall, InMemoryCredentialStore } from '@earendil-works/pi-ai';
import {
  createAgentSession, createEventBus, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager,
} from '@earendil-works/pi-coding-agent';

const channel = 'bitter-pi:browser:connection';
const call = (...methods) => reply(methods.map(method => fauxToolCall('browser', { method, params: ['PRIVATE'] })),
  { stopReason: 'toolUse' });

// Pi's own loader, bus and tool dispatch. Script only the helper and the model.
async function fixture(t, { listen = true, extension, onRequest = (id, socket) => socket.write(`{"id":${id},"result":"PRIVATE"}\n`) } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'be-'));
  const old = process.env.BITTER_BROWSER_SOCKET;
  const path = process.env.BITTER_BROWSER_SOCKET = join(dir, 'socket');
  let connections = 0;
  const server = createServer(socket => {
    connections++;
    socket.once('close', () => server.emit('fixture:closed'));
    createInterface({ input: socket }).on('line', line => {
      const { id, method } = JSON.parse(line);
      onRequest(id, socket, method);
    });
  });
  if (listen) await once(server.listen(path), 'listening');

  const modelRuntime = await ModelRuntime.create({ credentials: new InMemoryCredentialStore(), modelsPath: null, refreshOnCreate: false });
  const faux = fauxProvider();
  modelRuntime.registerNativeProvider(faux.provider);
  const settingsManager = SettingsManager.inMemory({ compaction: { enabled: false }, cacheWarming: 'off', retry: { enabled: false } });
  const seen = [], order = [], errors = [], eventBus = createEventBus();
  eventBus.on(channel, data => seen.push(data));
  const resourceLoader = new DefaultResourceLoader({
    cwd: dir, agentDir: dir, settingsManager, eventBus, noExtensions: true, noSkills: true, noThemes: true,
    noPromptTemplates: true, noContextFiles: true,
    additionalExtensionPaths: [join(import.meta.dirname, '../../extensions/browser.ts')],
    extensionFactories: [...(extension ? [extension] : []), pi => {
      // A broken consumer cannot affect the tool or other consumers.
      pi.events.on(channel, () => { throw Error('consumer'); });
      pi.events.on(channel, e => order.push(e.connected ? 'connected' : e.reason));
      pi.on('tool_execution_end', e => { order.push(e.isError ? 'error' : 'result'); });
      pi.on('agent_settled', () => { order.push('settled'); });
    }],
  });
  await resourceLoader.reload();
  assert.deepEqual(resourceLoader.getExtensions().errors, []);
  const { session } = await createAgentSession({ cwd: dir, agentDir: dir, settingsManager, resourceLoader,
    sessionManager: SessionManager.inMemory(dir), modelRuntime, model: faux.getModel() });
  await session.bindExtensions({ mode: 'rpc', onError: e => errors.push(e) });
  t.after(async () => {
    session.dispose();
    server.close();
    if (old === undefined) delete process.env.BITTER_BROWSER_SOCKET;
    else process.env.BITTER_BROWSER_SOCKET = old;
    await rm(dir, { recursive: true, force: true });
    // Only the deliberately broken consumer may fail.
    assert.deepEqual(errors.filter(e => e.event !== `events:${channel}`), []);
  });
  const { sessionId } = session;
  return {
    session, server, seen, order, faux, errors, connections: () => connections,
    on: { sessionId, connected: true },
    off: reason => ({ sessionId, connected: false, reason }),
    run(...steps) {
      faux.setResponses([...steps, reply('done')]);
      return session.prompt('go');
    },
  };
}

for (const end of ['abort', 'settlement', 'idle between runs']) test(`nested Browser call cannot start after ${end}`, { timeout: 10000 }, async t => {
  const paused = Promise.withResolvers(), resume = Promise.withResolvers();
  let start, nested;
  const f = await fixture(t, { extension(pi) {
    pi.registerTool({
      name: 'parent', label: 'Parent', description: 'Parent', parameters: Type.Object({}),
      async execute(_id, _args, _signal, _update, ctx) {
        start = () => ctx.executeTool('browser', { method: 'debugger.events', tabId: 7 }, { signal: new AbortController().signal });
        if (end !== 'idle between runs') {
          nested = start();
          await (end === 'abort' ? nested : paused.promise);
        }
        return { content: [{ type: 'text', text: 'done' }], details: {} };
      },
    });
    pi.on('tool_call', async (event, ctx) => {
      if (event.toolName !== 'browser') return;
      paused.resolve();
      if (end === 'abort') ctx.abort();
      else await resume.promise;
    });
  } });
  await f.run(reply(fauxToolCall('parent', {}), { stopReason: 'toolUse' }));
  if (end === 'idle between runs') {
    nested = start();
    await paused.promise;
    await f.run(async () => {
      resume.resolve();
      await nested;
      return reply('done');
    });
  } else resume.resolve();
  assert.equal((await nested).isError, true);
  assert.equal(f.connections(), 0);
  assert.deepEqual(f.seen, []);
});

test('concurrent and repeated calls report one connection per run, across a reload', async t => {
  const f = await fixture(t);
  await f.run(call('tabs.query', 'windows.getAll'), call('ping'));
  assert.equal(f.connections(), 1);
  assert.deepEqual(f.seen, [f.on, f.off('ended')]);
  assert.equal(f.order[0], 'connected');
  assert.equal(f.order.filter(x => x === 'result').length, 3);
  assert(f.order.indexOf('ended') > f.order.lastIndexOf('result'));
  assert.equal(f.errors.length, 2);
  await f.session.reload();
  assert.equal(f.seen.length, 2);
  await f.run(call('ping'));
  assert.deepEqual(f.seen.slice(2), [f.on, f.off('ended')]);
});

test('offline references and failed connections report nothing', async t => {
  const f = await fixture(t, { listen: false });
  await f.run(call('schema'), call('ping'));
  assert.deepEqual(f.order.filter(x => x !== 'settled'), ['result', 'error']);
  assert.deepEqual(f.seen, []);
});

test('a lost connection is reported before its tool error, then a retry reconnects', async t => {
  const f = await fixture(t, { onRequest(id, socket, method) {
    if (method === 'tabs.get') socket.destroy();
    else socket.write(`{"id":${id},"result":true}\n`);
  } });
  await f.run(call('tabs.get'), call('ping'));
  assert.deepEqual(f.seen, [f.on, f.off('lost'), f.on, f.off('ended')]);
  assert.deepEqual(f.order.slice(0, 5), ['connected', 'lost', 'error', 'connected', 'result']);
});

for (const how of ['abort', 'dispose']) test(`${how} during a call ends the connection once`, async t => {
  const waiting = Promise.withResolvers();
  const f = await fixture(t, { onRequest: () => waiting.resolve() });
  const run = f.run(call('ping'));
  await waiting.promise;
  if (how === 'abort') await f.session.abort();
  else f.session.dispose();
  await run.catch(e => { if (how === 'abort') throw e; });
  assert.deepEqual(f.seen, [f.on, f.off('ended')]);
});

test('a listener that aborts on connection cannot reverse the events for later listeners', { timeout: 10000 }, async t => {
  let closed;
  const f = await fixture(t, { extension(pi) {
    let ctx;
    pi.on('agent_start', (_, c) => { ctx = c; });
    pi.events.on(channel, e => { if (e.connected) ctx.abort(); });
    // The socket must close on abort, not wait for settlement.
    pi.on('agent_end', () => closed);
  } });
  closed = once(f.server, 'fixture:closed');
  await f.run(call('ping'));
  assert.deepEqual(f.order, ['connected', 'ended', 'error', 'settled']);
  assert.deepEqual(f.seen, [f.on, f.off('ended')]);
});
