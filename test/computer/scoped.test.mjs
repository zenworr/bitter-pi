import assert from 'node:assert/strict';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import {
  fauxAssistantMessage as reply, fauxProvider, fauxToolCall as call, InMemoryCredentialStore, InMemoryModelsStore,
} from '@earendil-works/pi-ai';
import {
  createAgentSessionFromServices, createAgentSessionRuntime, createCodemodeExtension,
  DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager,
} from '@earendil-works/pi-coding-agent';
import { devices } from './devices.mjs';

// A regression to terminal defaults must never contact an actual desktop.
process.env.BITTER_BROWSER_SOCKET = process.env.BITTER_COMPUTER_SOCKET = '/dev/null/control.sock';
const packed = process.env.BITTER_PI_PACKED === '1';
const { createBrowser } = await import(packed ? 'bitter-pi/browser' : '../../sdk/browser.ts');
const { createComputer } = await import(packed ? 'bitter-pi/computer' : '../../sdk/computer.ts');

const root = join(import.meta.dirname, '../..', packed ? 'node_modules/bitter-pi' : '');

async function checkReferences(browser, computer) {
  for (const path of [browser.browser, browser.javascript, browser.extensions, computer.protocol,
    computer.accessibility.ax, join(computer.accessibility['at-spi2'], 'Accessible.xml')]) {
    assert.ok(path.startsWith(join(root, 'src/')), path);
    const file = await stat(path);
    assert.ok(file.isFile() && file.size, path);
  }
}

test('terminal entries load both setup commands and offline references from the package', async t => {
  const cwd = await mkdtemp('/tmp/bp-d-');
  t.after(() => rm(cwd, { force: true, recursive: true }));
  const names = ['browser', 'computer'];
  const loader = new DefaultResourceLoader({
    cwd, agentDir: cwd, settingsManager: SettingsManager.inMemory(), noExtensions: true,
    noSkills: true, noThemes: true, noPromptTemplates: true, noContextFiles: true,
    additionalExtensionPaths: names.map(name => join(root, `extensions/${name}.ts`)),
  });
  await loader.reload();
  const { extensions, errors, runtime } = loader.getExtensions();
  t.after(() => runtime.invalidate());
  assert.deepEqual(errors, []);
  const schemas = [];
  for (const name of names) {
    const ext = extensions.find(e => e.commands.has(name));
    const messages = [];
    await ext.commands.get(name).handler('--help', {
      hasUI: true, mode: 'tui', ui: { setStatus() {}, notify: text => messages.push(text) },
    });
    assert.match(messages[0], new RegExp(`^Usage: bitter-pi ${name} `));
    const ctx = { cwd, sessionManager: { getSessionId: () => 'offline' } };
    const result = await ext.tools.get(name).definition.execute('probe', { method: 'schema' }, undefined, undefined, ctx);
    schemas.push(result.structuredContent);
  }
  await checkReferences(...schemas);
});

const actions = [
  ['browser', { method: 'tabs.query', params: [{}] }],
  ['computer', { method: 'capabilities' }],
  ['computer', { method: 'input', params: { events: [] } }],
];

async function open(t, cwd, peer, nested) {
  const faux = fauxProvider();
  const modelRuntime = await ModelRuntime.create({ credentials: new InMemoryCredentialStore(),
    modelsStore: new InMemoryModelsStore(), modelsPath: null, refreshOnCreate: false });
  modelRuntime.registerNativeProvider(faux.provider);
  const errors = [], tools = ['browser', 'computer'];
  const extensionFactories = [createBrowser(peer.browser), createComputer(peer.computer)];
  if (nested) {
    extensionFactories.push(createCodemodeExtension({ models: false }));
    tools.push('codemode');
  }
  const runtime = await createAgentSessionRuntime(async ({ sessionManager }) => {
    const settingsManager = SettingsManager.inMemory({ cacheWarming: 'off', retry: { enabled: false } });
    const resourceLoader = new DefaultResourceLoader({
      cwd, agentDir: cwd, settingsManager, noExtensions: true, noSkills: true, noThemes: true,
      noPromptTemplates: true, noContextFiles: true, extensionFactories,
    });
    await resourceLoader.reload();
    const loaded = resourceLoader.getExtensions();
    assert.deepEqual(loaded.errors, []);
    for (const ext of loaded.extensions) for (const name of ['browser', 'computer']) assert.ok(!ext.commands.has(name));
    const services = { cwd, agentDir: cwd, modelRuntime, settingsManager, resourceLoader, diagnostics: [] };
    const result = await createAgentSessionFromServices({ services, sessionManager, model: faux.getModel(), tools });
    return { ...result, services, diagnostics: [] };
  }, { cwd, agentDir: cwd, sessionManager: SessionManager.inMemory(cwd) });
  let closing;
  const close = () => closing ??= runtime.dispose().finally(() => modelRuntime.dispose());
  t.after(close);
  const { session } = runtime;
  await session.bindExtensions({ onError: e => errors.push(e.error) });
  assert.deepEqual(errors, []);
  assert.equal(peer.sockets.size, 0);
  async function run() {
    const calls = [...actions, ['browser', { method: 'schema' }], ['computer', { method: 'schema' }]];
    const code = `return await Promise.all([${calls.map(([tool, args]) => `tools.${tool}(${JSON.stringify(args)})`)}])`;
    const start = session.messages.length;
    const batch = nested ? [call('codemode', { code })] : calls.map(([tool, args]) => call(tool, args));
    faux.setResponses([reply(batch, { stopReason: 'toolUse' }), reply('done')]);
    await session.prompt('check routes');
    assert.deepEqual(errors, []);
    if (closing) return;
    const results = session.messages.slice(start).filter(m => m.role === 'toolResult');
    assert.ok(results.every(m => !m.isError), JSON.stringify(results));
    const values = results.map(m => JSON.parse(m.content.at(-1).text));
    return nested ? values[0] : values;
  }
  return { run, close };
}

test('device factories require explicit absolute paths', () => {
  for (const create of [createBrowser, createComputer]) for (const path of [undefined, '', './control.sock']) {
    assert.throws(() => create(path), /absolute/);
  }
});

test('same-cwd SDK roots route direct and Code Mode calls independently, including input and disposal',
  { timeout: 20000 }, async t => {
    const cwd = await mkdtemp('/tmp/bp-d-'); // Short enough for macOS Unix sockets.
    t.after(() => rm(cwd, { force: true, recursive: true }));
    let hold = false;
    const a = await devices(t, cwd, 'A', () => hold), b = await devices(t, cwd, 'B');
    const first = await open(t, cwd, a, true), second = await open(t, cwd, b, false);
    async function check(root, peer, owner) {
      const start = peer.requests.length;
      const values = await root.run();
      assert.deepEqual(values.slice(0, 3), actions.map(([, { method }]) => ({ owner, method })));
      assert.deepEqual(values.slice(3).map(v => v.socket), [peer.browser, peer.computer]);
      await checkReferences(...values.slice(3));
      const sent = peer.requests.slice(start);
      assert.deepEqual(sent.map(r => [r.device, r.method]).sort(), actions.map(([name, a]) => [name, a.method]).sort());
      assert.equal(new Set(sent.map(r => r.client.id)).size, 1, 'three new connections for one run');
      await t.waitFor(() => assert.equal(peer.sockets.size, 0));
    }
    await Promise.all([check(first, a, 'A'), check(second, b, 'B')]);
    assert.notEqual(a.requests[0].client.session, b.requests[0].client.session);
    hold = true;
    async function disposeWhileHeld() {
      await t.waitFor(() => assert.equal(a.requests.length, 6));
      assert.equal(a.sockets.size, 3);
      await check(second, b, 'B');
      await first.close();
    }
    await Promise.all([first.run(), disposeWhileHeld()]);
    await t.waitFor(() => assert.equal(a.sockets.size, 0));
    await check(second, b, 'B');
    assert.equal(a.requests.length, 6);
  });

test('offline SDK destinations name the socket and desktop switch, not terminal setup commands', async t => {
  const dir = await mkdtemp('/tmp/bp-d-');
  t.after(() => rm(dir, { force: true, recursive: true }));
  const ctx = { cwd: dir, sessionManager: { getSessionId: () => 'offline' } };
  for (const [factory, label] of [[createBrowser, 'Browser access'], [createComputer, 'Desktop access']]) {
    let tool;
    const path = `${dir}/missing.sock`;
    factory(path)({ on() {}, registerTool(def) { tool = def; }, events: { emit() {} } });
    await assert.rejects(tool.execute('probe', { method: 'ping' }, undefined, undefined, ctx), error => {
      assert.ok(error.message.includes(path));
      assert.ok(error.message.includes(label));
      assert.match(error.message, /ENOENT/);
      assert.doesNotMatch(error.message, /run \//);
      return true;
    });
  }
});

for (const [device, factory, action, uncertain] of [
  ['browser', createBrowser, 'tabs.create', /Browser disconnected\. Commands may have run/],
  ['computer', createComputer, 'AXUIElementPerformAction', /Computer disconnected\. Requests may have taken effect/],
]) test(`${device}: a lost batch keeps confirmed replies, rejects pending calls and never replays`, { timeout: 5000 }, async t => {
  const cwd = await mkdtemp('/tmp/bp-d-');
  t.after(() => rm(cwd, { force: true, recursive: true }));
  let first;
  const peer = await devices(t, cwd, 'drop', ({ id, method }, socket) => {
    if (method === 'ping') return;
    if (!first) first = id;
    else socket.end(`{"id":${first},"result":true}\n{"id":${id},"result":`);
    return true;
  });
  let tool;
  const cancel = new AbortController();
  factory(peer[device])({ on() {}, registerTool(def) { tool = def; }, events: {
    emit(_, event) {
      // A listener reacting to connection loss must not replace its cause.
      if (event.reason === 'lost') cancel.abort(Error('listener stopped'));
    },
  } });
  const ctx = { cwd, sessionManager: { getSessionId: () => 'drop' } };
  const ask = (method, signal) => tool.execute('probe', { method, timeoutMs: 0 }, signal, undefined, ctx);
  const confirmed = ask(action);
  const pending = assert.rejects(ask(action, cancel.signal), uncertain);
  assert.equal((await confirmed).structuredContent, true);
  await pending;
  assert.deepEqual((await ask('ping')).structuredContent, { owner: 'drop', method: 'ping' });
  assert.deepEqual(peer.requests.map(r => r.method), [action, action, 'ping']);
});
