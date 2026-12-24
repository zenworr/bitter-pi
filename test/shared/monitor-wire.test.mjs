import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { hostname, tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { createInterface } from 'node:readline';
import { test } from 'node:test';
import { setMonitorName } from '../../src/shared/monitor-client.ts';
import { fauxAssistantMessage as reply, fauxProvider, fauxToolCall, InMemoryCredentialStore } from '@earendil-works/pi-ai';
import { createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager } from '@earendil-works/pi-coding-agent';

const requests = [
  ['browser', { method: 'Runtime.enable', tabId: 7, sessionId: 'cdp-child' }],
  ['computer', { method: 'capabilities' }],
  ['computer', { method: 'input', params: { events: [{ type: 'text', text: 'private input' }] } }],
];
const batch = () => reply(requests.map(([name, args]) => fauxToolCall(name, args)), { stopReason: 'toolUse' });

// Both products resolve their sockets on import. Record the complete wire objects,
// including the first method, so a separate handshake or an extra field fails.
async function peer(t) {
  const dir = mkdtempSync(join(tmpdir(), 'monitor-'));
  const path = join(dir, 'peer');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const [key, value] of Object.entries({ BITTER_BROWSER_SOCKET: path, BITTER_COMPUTER_SOCKET: path, XDG_CACHE_HOME: dir })) {
    const old = process.env[key];
    process.env[key] = value;
    t.after(() => { if (old === undefined) delete process.env[key]; else process.env[key] = old; });
  }
  const connections = [];
  const server = createServer(socket => {
    const lines = [];
    connections.push(lines);
    createInterface({ input: socket }).on('line', line => {
      const request = JSON.parse(line);
      lines.push(request);
      if (lines.length === 3) return socket.destroy();
      socket.write(JSON.stringify({ id: request.id, result: true }) + '\n');
    });
  });
  await once(server.listen(path), 'listening');
  t.after(() => server.close());

  return { dir, connections };
}

test('one private run identity on each Browser and Computer socket, including reconnects', { timeout: 15000 }, async t => {
  const { dir, connections } = await peer(t);
  const settingsManager = SettingsManager.inMemory({ cacheWarming: 'off', retry: { enabled: false } });
  const resourceLoader = new DefaultResourceLoader({ cwd: dir, agentDir: dir, settingsManager,
    noExtensions: true, noSkills: true, noThemes: true, noPromptTemplates: true, noContextFiles: true,
    additionalExtensionPaths: ['browser', 'computer'].map(name => join(import.meta.dirname, `../../extensions/${name}.ts`)) });
  await resourceLoader.reload();
  assert.deepEqual(resourceLoader.getExtensions().errors, []);
  const modelRuntime = await ModelRuntime.create({ credentials: new InMemoryCredentialStore(), modelsPath: null,
    modelsStorePath: join(dir, 'catalog'), refreshOnCreate: false });
  const faux = fauxProvider();
  modelRuntime.registerNativeProvider(faux.provider);
  const sessionManager = SessionManager.inMemory(dir);
  sessionManager.appendSessionInfo('private session title');
  const { session } = await createAgentSession({ cwd: dir, agentDir: dir, settingsManager, resourceLoader,
    modelRuntime, model: faux.getModel(), sessionManager, noTools: 'builtin' });
  t.after(() => session.dispose());
  await session.bindExtensions({ mode: 'rpc' });
  faux.setResponses([batch(), batch(), batch(), batch(), reply('done'), batch(), reply('done')]);
  await session.prompt('private prompt');
  assert.equal(connections.length, 6);
  setMonitorName(sessionManager, 'reviewer');
  await session.prompt('new run');
  assert.equal(connections.length, 9);

  const first = connections[0][0].client, next = connections[6][0].client;
  for (const [client, name] of [[first, 'Pi'], [next, 'reviewer']]) {
    assert.ok(client);
    assert.match(client.id, /^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/);
    assert.notEqual(client.id, session.sessionId);
    assert.match(client.session, /^[a-f0-9]{8}$/);
    assert.deepEqual(client, { id: client.id, session: first.session, name, project: basename(dir), host: hostname().split('.')[0] });
  }
  assert.notEqual(first.id, next.id);
  for (const [, args] of requests) {
    const sockets = connections.filter(lines => lines[0].method === args.method);
    assert.deepEqual(sockets.map(lines => lines.length), [3, 1, 1]);
    for (const [i, lines] of sockets.entries()) {
      for (const [j, request] of lines.entries()) {
        const expected = { id: request.id, ...args };
        if (j === 0) expected.client = i === 2 ? next : first;
        assert.deepEqual(request, expected);
      }
    }
  }
});

test('bare SDK calls respect child renames and cannot supply their own client', { timeout: 10000 }, async t => {
  const { dir, connections } = await peer(t);
  const ctx = { cwd: dir, sessionManager: { getSessionId: () => 'private-session-id' } };
  for (const product of ['browser', 'computer']) {
    const { default: extension } = await import(`../../src/${product}/index.ts?bare`);
    const hooks = {};
    let tool;
    extension({
      registerCommand() {}, registerTool(definition) { tool = definition; },
      on(name, fn) { hooks[name] = fn; }, events: { emit() {} },
    });
    setMonitorName(ctx.sessionManager, 'reviewer');
    t.after(() => hooks.agent_settled());
    const call = method => tool.execute('call', { method, client: { name: 'spoof' } }, undefined, undefined, ctx);
    const before = connections.length;
    await call('schema');
    assert.equal(connections.length, before);
    await Promise.all([call('ping'), call('ping')]);
    assert.equal(connections.length, before + 1);
    const [first, second] = connections[before];
    assert.equal(first.client.name, 'reviewer');
    assert.deepEqual(second, { id: second.id, method: 'ping' });
    hooks.agent_end();
    setMonitorName(ctx.sessionManager, 'editor');
    await call('ping');
    const renamed = connections[before + 1][0].client;
    assert.equal(renamed.name, 'editor');
    assert.notEqual(renamed.id, first.client.id);
    if (product === 'browser') {
      hooks.agent_end();
      const params = { expression: 'x'.repeat(1024 * 1024 - 100) };
      await tool.execute('big', { method: 'Runtime.evaluate', params }, undefined, undefined, ctx);
      assert.equal(connections[before + 2][0].client, undefined);
    }
  }
});
