import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createConnection } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { test as nodeTest } from 'node:test';
import { promisify } from 'node:util';
import { fauxAssistantMessage as reply, fauxProvider, InMemoryCredentialStore } from '@earendil-works/pi-ai';
import { createAgentSession, createEventBus, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager } from '@earendil-works/pi-coding-agent';
import { listing } from './listing.mjs';

const test = (name, fn) => nodeTest(name, { skip: process.platform === 'win32', timeout: 15000 }, fn);
const message = { from: 'build', input: 'done 🌱\nsecond line' };
function letter({timestamp, ...fields}) {
  assert(Number.isSafeInteger(timestamp) && timestamp > 0);
  return fields;
}
function received(result) {
  return { ...result, message: letter(result.message) };
}
const line = JSON.stringify(message) + '\n';
const sockets = dir => readdirSync(dir, { recursive: true, withFileTypes: true })
  .filter(e => e.isSocket()).map(e => join(e.parentPath, e.name));
const extension = name => resolve(import.meta.dirname, `../../extensions/${name}.ts`);

async function fixture(t, extensions = ['jobs']) {
  const cwd = mkdtempSync(join(tmpdir(), 'addr-')), agentDir = join(cwd, 'home');
  mkdirSync(agentDir);
  const env = { HOME: cwd, TMPDIR: cwd, XDG_CACHE_HOME: cwd, PI_CODING_AGENT_DIR: agentDir,
    PI_CODING_AGENT_SESSION_DIR: cwd, PI_OFFLINE: '1' };
  const original = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]]));
  Object.assign(process.env, env);
  const sessions = new Set(), errors = [], eventBus = createEventBus();
  t.after(() => {
    for (const s of sessions) s.dispose();
    for (const [k, v] of Object.entries(original)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    rmSync(cwd, { force: true, recursive: true });
    assert.deepEqual(errors, []);
  });
  const modelRuntime = await ModelRuntime.create({ credentials: new InMemoryCredentialStore(), modelsPath: null, refreshOnCreate: false });
  const faux = fauxProvider();
  modelRuntime.registerNativeProvider(faux.provider);
  faux.setResponses([reply('awake'), reply('again')]);
  const sm = SessionManager.create(cwd, cwd);
  sm.appendMessage({ role: 'user', content: 'hello', timestamp: Date.now() });
  const base = sm.appendMessage(reply('ready'));
  async function open(sessionManager, enabled = extensions) {
    const settingsManager = SettingsManager.inMemory({ cacheWarming: 'off', retry: { enabled: false } });
    const resourceLoader = new DefaultResourceLoader({ cwd, agentDir, settingsManager, eventBus, noExtensions: true,
      noSkills: true, noThemes: true, noContextFiles: true, noPromptTemplates: true,
      additionalExtensionPaths: enabled.map(extension) });
    await resourceLoader.reload();
    assert.deepEqual(resourceLoader.getExtensions().errors, []);
    const { session } = await createAgentSession({ cwd, agentDir, sessionManager, settingsManager, resourceLoader,
      modelRuntime, model: faux.getModel() });
    sessions.add(session);
    await session.bindExtensions({ mode: 'rpc', onError: e => errors.push(e.error) });
    const run = async (name, args = {}) => (await session.getToolDefinition(name).execute('sdk', args, undefined, undefined,
      session.extensionRunner.createToolContext('sdk'))).structuredContent;
    async function address() {
      const result = await run('processes');
      const [row] = listing(result);
      assert.equal(row.id, result.self);
      assert.equal(row.kind, 'session');
      assert.equal(typeof row.socket, 'string');
      return row.socket;
    }
    return { session, run, address, dispose() { sessions.delete(session); session.dispose(); } };
  }
  const duplicate = enabled => open(SessionManager.open(sm.getSessionFile(), cwd), enabled);
  return { ...await open(sm), cwd, sm, base, faux, reopen: () => open(sm), duplicate };
}

async function post(path, text = line) {
  const client = createConnection(path);
  const data = [];
  client.on('data', b => data.push(b));
  client.end(text);
  await once(client, 'close');
  assert.deepEqual(data, []);
}

test('one private socket for both extensions wakes an idle Pi from the shell, including after reload', async t => {
  const f = await fixture(t, ['agents', 'jobs']);
  let previous;
  for (const answer of ['awake', 'again']) {
    if (previous) {
      await f.session.reload();
      assert(!existsSync(dirname(previous)));
    }
    const path = await f.address();
    assert(Buffer.byteLength(path) < 104);
    assert.equal(statSync(dirname(path)).mode & 0o777, 0o700);
    assert(statSync(path).isSocket());
    assert.equal(statSync(path).mode & 0o777, 0o600);
    assert.deepEqual(sockets(f.cwd), [path]);
    await promisify(execFile)('sh', ['-c', `printf '%s' "$1" | "$2" -e 'process.stdin.pipe(require("node:net").connect(process.argv[1]))' "$3"`,
      'post', line, process.execPath, path]);
    await t.waitFor(() => assert.equal(f.session.getLastAssistantText(), answer));
    await f.session.waitForIdle();
    const mail = f.sm.getBranch().filter(e => e.customType === 'bitter-pi:mail');
    assert.deepEqual(mail.map(e => letter(JSON.parse(e.content))), previous ? [message, message] : [message]);
    previous = path;
  }
  await f.session.extensionRunner.emit({ type: 'session_shutdown', reason: 'quit' });
  assert(!existsSync(dirname(previous)));
});

test('a subagent loading both extensions shares the main session socket', async t => {
  const f = await fixture(t, ['jobs', 'agents']), path = await f.address();
  writeFileSync(join(f.cwd, 'home/settings.json'), JSON.stringify({ extensions: ['jobs', 'agents'].map(extension) }));
  let during;
  f.faux.setResponses([async () => { during = sockets(f.cwd); return reply('done'); }]);
  const { id } = await f.run('agent_run', { subagent_type: 'general-purpose', prompt: 'Check', description: 'Check', notify: false });
  const { results: [result] } = await f.run('wait', { completionOf: id });
  assert.equal(result.result, 'done', result.error);
  assert.deepEqual(during, [path]);
  assert.equal(await f.address(), path);
});

test('one UTF-8 line per connection; invalid and unfinished messages do not reach wait', async t => {
  const f = await fixture(t, ['agents']);
  const path = await f.address();
  await f.session.extensionRunner.emit({ type: 'ui_prompt_start' });
  for (const bad of [line.trimEnd(), 'null\n', 'bad\n' + line, '{}\n', '{"input":"x"}\n',
    '{"from":"","input":"x"}\n', '{"from":7,"input":"x"}\n', '{"from":"x","input":null}\n']) await post(path, bad);
  const pending = f.run('wait');
  const first = createConnection(path), bytes = Buffer.from(line), split = bytes.indexOf('🌱') + 1;
  first.write(bytes.subarray(0, split));
  await post(path, JSON.stringify({ from: 'other', input: '' }) + '\n');
  assert.deepEqual(received(await pending), { event: 'ready', message: { from: 'other', input: '' } });
  first.write(Buffer.concat([bytes.subarray(split), bytes]));
  await once(first, 'close');
  assert.deepEqual(received(await f.run('wait', { timeout_ms: 0 })), { event: 'ready', message });
  assert.deepEqual(await f.run('wait', { timeout_ms: 0 }), { event: 'timeout' });
  await assert.rejects(f.run('send', { to: message.from, input: 'reply' }), /No live process/);
  assert.equal(f.faux.state.callCount, 0);
});

test('invalid UTF-8 in a JSON string cannot wake an idle session', async t => {
  const f = await fixture(t), path = await f.address();
  await post(path, Buffer.from('{"from":"build","input":"café"}\n', 'latin1'));
  await post(path, Buffer.concat([Buffer.from(line), Buffer.from([0xff])]));
  await t.waitFor(() => assert.equal(f.session.getLastAssistantText(), 'awake'));
  await f.session.waitForIdle();
  assert.equal(f.faux.state.callCount, 1);
  assert.deepEqual(f.sm.getBranch().filter(e => e.customType === 'bitter-pi:mail').map(e => letter(JSON.parse(e.content))), [message]);
});

test('pending mail stays on the branch that received it', async t => {
  const f = await fixture(t);
  const path = await f.address();
  await f.session.extensionRunner.emit({ type: 'ui_prompt_start' });
  const here = f.sm.appendMessage(reply('this branch'));
  await post(path);
  await f.session.navigateTree(f.base);
  assert.deepEqual(await f.run('wait', { timeout_ms: 0 }), { event: 'timeout' });
  await f.session.navigateTree(here);
  assert.deepEqual(received(await f.run('wait', { timeout_ms: 0 })), { event: 'ready', message });
});

test('duplicate SDK sessions have independent addresses; direct disposal disconnects unfinished clients', async t => {
  const a = await fixture(t), b = await a.duplicate();
  assert.equal(a.session.sessionId, b.session.sessionId);
  const first = await a.address(), second = await b.address();
  assert.notEqual(first, second);
  assert.equal((await a.run('processes')).count, 1);
  const client = createConnection(first);
  client.write('{');
  const reading = a.run('wait');
  await post(first);
  assert.deepEqual(received(await reading), { event: 'ready', message });
  const closed = once(client, 'close');
  a.dispose();
  await closed;
  assert(!existsSync(dirname(first)));
  const pending = b.run('wait');
  await post(second);
  assert.deepEqual(received(await pending), { event: 'ready', message });
  b.dispose();
  assert(!existsSync(dirname(second)));
});

test('same-ID peers without a listener cannot dispose a live session', async t => {
  const a = await fixture(t);
  await a.session.extensionRunner.emit({ type: 'session_shutdown', reason: 'quit' });
  const b = await a.duplicate(), path = await b.address();
  a.dispose();
  assert.equal(await b.address(), path);
  const peer = await a.duplicate([]);
  peer.dispose();
  assert.equal(await b.address(), path);
  await post(path);
  await t.waitFor(() => assert.equal(b.session.getLastAssistantText(), 'awake'));
  await b.session.waitForIdle();
});

test('a reopened SDK manager gets a usable address even with a long UTF-8 temp path', async t => {
  const f = await fixture(t), path = await f.address();
  f.dispose();
  assert(!existsSync(path));
  process.env.TMPDIR = join(f.cwd, 'é'.repeat(60));
  mkdirSync(tmpdir());
  const next = await f.reopen(), pending = next.run('wait');
  const fresh = await next.address();
  assert(Buffer.byteLength(fresh) < 104);
  await post(fresh);
  assert.deepEqual(received(await pending), { event: 'ready', message });
});

test('a removed socket directory does not interrupt shutdown or strand readers', async t => {
  const f = await fixture(t);
  const path = await f.address();
  rmSync(dirname(path), { recursive: true });
  const waiting = assert.rejects(f.run('wait', { timeout_ms: 1000 }), /disconnected/);
  await f.session.extensionRunner.emit({ type: 'session_shutdown', reason: 'quit' });
  await waiting;
});

test('overlapping sessions share one exit hook and can safely close again after it runs', async () => {
  const { address } = await import('../../src/shared/address.ts');
  const other = await import('../../src/shared/address.ts?reload');
  const before = process.listeners('exit');
  const listeners = Array.from({ length: 12 }, (_, i) => (i % 2 ? address : other.address)(assert.fail, assert.fail));
  try {
    const hooks = process.listeners('exit').filter(fn => !before.includes(fn));
    assert.equal(hooks.length, 1);
    rmSync(dirname(listeners[0].path), { recursive: true });
    hooks[0]();
    for (const listener of listeners) assert(!existsSync(dirname(listener.path)));
  } finally { for (const listener of listeners) listener.close(); }
  assert.deepEqual(process.listeners('exit'), before);
});
