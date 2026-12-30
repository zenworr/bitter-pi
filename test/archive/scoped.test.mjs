// Real Pi dispatch and workers. A host operation consumes the live file, not a coding tool.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import {
  appendFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync,
} from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { after } from 'node:test';
import { Type } from 'typebox';
import {
  fauxAssistantMessage as reply, fauxProvider, fauxToolCall as call, InMemoryCredentialStore, InMemoryModelsStore,
} from '@earendil-works/pi-ai';
import {
  createAgentSessionFromServices, createAgentSessionRuntime, createCodemodeExtension,
  DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager,
} from '@earendil-works/pi-coding-agent';

const { createArchive } = await import(process.env.BITTER_PI_PACKED === '1' ? 'bitter-pi/archive' : '../../extensions/archive.ts');
// One process, one synthetic ambient profile. Neither session should read or update it.
const cwd = mkdtempSync(join(tmpdir(), 'archive-sdk-'));
after(() => rmSync(cwd, { force: true, recursive: true }));
Object.assign(process.env, {
  HOME: cwd, USERPROFILE: cwd, PI_CODING_AGENT_DIR: cwd, PI_CODING_AGENT_SESSION_DIR: join(cwd, 'ambient'),
  XDG_CONFIG_HOME: join(cwd, 'config'), XDG_CACHE_HOME: cwd, XDG_DATA_HOME: cwd, CLAUDE_CONFIG_DIR: cwd, CODEX_HOME: cwd,
});
const lines = (...rows) => rows.map(row => JSON.stringify(row) + '\n').join('');
const message = (content, id = 'u') => ({ type: 'message', id, message: { role: 'user', content } });
const key = (source, id = 'same') => `${hostname()}:${source}:${id}`;
const peer = (path, text) => writeFileSync(path, lines({ session: 'remote:pi:x', role: 'user', text }));
const local = name => ['pi', 'nested', 'claude', 'codex', 'opencode'].map(source => `${name}-${source}`);
mkdirSync(process.env.PI_CODING_AGENT_SESSION_DIR);
writeFileSync(join(process.env.PI_CODING_AGENT_SESSION_DIR, 'one.jsonl'), lines({ type: 'session', id: 'same' }, message('ambient')));
mkdirSync(join(cwd, 'config/pi-global-memory'), { recursive: true });
writeFileSync(join(cwd, 'config/pi-global-memory/exclude.json'), 'invalid terminal rules');

function seed(name) {
  const base = join(cwd, name);
  const roots = { pi: join(base, 'pi'), claude: join(base, 'claude'), codex: join(base, 'codex'),
    opencode: join(base, 'opencode.db'), cache: join(base, 'cache') };
  for (const dir of [join(roots.pi, 'project'), roots.claude, roots.codex, roots.cache]) mkdirSync(dir, { recursive: true });
  writeFileSync(join(roots.pi, 'one.jsonl'), lines({ type: 'session', id: 'same' }, message(`${name}-pi`),
    { type: 'message', id: 'a', message: { role: 'assistant', content: [
      { type: 'toolCall', id: 'c', name: 'test', arguments: { evidence: `${name}-detail` } },
    ] } }));
  writeFileSync(join(roots.pi, 'project/sub.jsonl'), lines({ type: 'session', id: name }, message(`${name}-nested`)));
  writeFileSync(join(roots.claude, 'one.jsonl'), lines({ type: 'user', sessionId: 'same', message: { role: 'user', content: `${name}-claude` } }));
  writeFileSync(join(roots.codex, 'one.jsonl'), lines({ type: 'session_meta', payload: { id: 'same' } },
    { type: 'response_item', payload: { type: 'message', role: 'user', content: `${name}-codex` } }));
  const db = new DatabaseSync(roots.opencode);
  db.exec(`CREATE TABLE session(id,directory,title,parent_id,time_created); CREATE TABLE message(id,session_id,data,time_created);
    CREATE TABLE part(id,message_id,data,time_created); INSERT INTO session VALUES('same','/tmp','test',NULL,123);
    INSERT INTO message VALUES('m','same','{"role":"user"}',123);
    INSERT INTO part VALUES('p','m','{"type":"text","text":"${name}-opencode"}',123)`);
  db.close();
  peer(join(roots.cache, 'peer.jsonl'), `${name}-unsolicited`);
  return roots;
}

async function open(t, factory, cache) {
  const fake = fauxProvider(), errors = [];
  const modelRuntime = await ModelRuntime.create({ credentials: new InMemoryCredentialStore(), modelsStore: new InMemoryModelsStore(),
    modelsPath: null, refreshOnCreate: false });
  modelRuntime.registerNativeProvider(fake.provider);
  await modelRuntime.setRuntimeApiKey('faux', 'test');
  const search = pi => pi.registerTool({
    name: 'find_rows', label: 'Search', description: 'Search the export',
    parameters: Type.Object({ path: Type.String(), count: Type.Integer(), query: Type.String() }),
    async execute(_, { path, count, query }) {
      assert.equal(dirname(dirname(path)), cache);
      assert.equal(statSync(path).mode & 0o777, 0o400);
      const rows = readFileSync(path, 'utf8').split('\n').filter(Boolean).map(JSON.parse);
      assert.equal(rows.length, count);
      const found = rows.map(r => r.text ?? r.arguments.evidence).filter(value => value.includes(query));
      return { content: [{ type: 'text', text: JSON.stringify(found.sort()) }], details: {} };
    },
  });
  const runtime = await createAgentSessionRuntime(async ({ sessionManager }) => {
    const settingsManager = SettingsManager.inMemory({ cacheWarming: 'off', retry: { enabled: false }, compaction: { enabled: false } });
    const resourceLoader = new DefaultResourceLoader({
      cwd, agentDir: cwd, settingsManager, noExtensions: true, noSkills: true, noThemes: true, noContextFiles: true,
      noPromptTemplates: true, systemPrompt: 'Offline Archive test.', appendSystemPrompt: [],
      extensionFactories: [factory, search, createCodemodeExtension({ models: false })],
    });
    await resourceLoader.reload();
    assert.deepEqual(resourceLoader.getExtensions().errors, []);
    const services = { cwd, agentDir: cwd, settingsManager, modelRuntime, resourceLoader, diagnostics: [] };
    const session = await createAgentSessionFromServices({ services, sessionManager, model: fake.getModel(),
      tools: ['archive', 'find_rows', 'codemode'] });
    return { ...session, services, diagnostics: [] };
  }, { cwd, agentDir: cwd, sessionManager: SessionManager.inMemory(cwd) });
  let closing;
  const close = () => closing ??= runtime.dispose().finally(() => modelRuntime.dispose());
  t.after(close);
  const { session } = runtime;
  await session.bindExtensions({ onError: e => errors.push(e.error) });
  assert.deepEqual(errors, []);
  const invoke = (name, args) => reply(call(name, args), { stopReason: 'toolUse' });
  async function check(expected, id, script = false) {
    const args = id ? { session: id } : {};
    const fail = expected instanceof RegExp;
    const steps = script ? [invoke('codemode', { code: `return await tools.find_rows({ ...await tools.archive({}), query: '-pi' })` })]
      : [invoke('archive', args)];
    const last = messages => messages.findLast(m => m.role === 'toolResult');
    if (!script && !fail) steps.push(({ messages }) => invoke('find_rows', { ...JSON.parse(last(messages).content[0].text), query: '' }));
    let result;
    fake.setResponses([...steps, ({ messages }) => { result = last(messages); return reply('done'); }]);
    await session.prompt('search');
    await session.waitForIdle();
    assert.deepEqual(errors, []);
    assert.equal(session.messages.at(-1).stopReason, 'stop', session.messages.at(-1).errorMessage);
    assert.equal(!!result.isError, fail, JSON.stringify(result.content));
    const text = result.content.at(-1).text;
    if (fail) assert.match(text, expected);
    else assert.deepEqual(JSON.parse(text), [...expected].sort());
    assert(!readdirSync(cache).some(name => name.startsWith('read-')), 'export survived settlement');
  }
  return { check, close };
}

test('scoped Archive requires absolute paths and an explicit cache', () => {
  assert.throws(() => createArchive(), /cache/);
  assert.throws(() => createArchive({}), /cache/);
  for (const name of ['cache', 'pi', 'claude', 'codex', 'opencode', 'exclude', 'peer'])
    assert.throws(() => createArchive({ cache: cwd, [name]: 'relative' }), /absolute/);
  assert.throws(() => createArchive({ cache: cwd, flat: 'false' }), /boolean/);
});

test('same IDs, distinct stores: direct detail, Code Mode search, held refresh and disposal', { timeout: 30000 }, async t => {
  const a = seed('A'), b = seed('B');
  a.peer = join(cwd, 'import.jsonl');
  peer(a.peer, 'A-peer');
  a.exclude = join(cwd, 'rules.json');
  writeFileSync(a.exclude, '{}');
  const options = { ...a }, factory = createArchive(options);
  Object.assign(options, b); // Mutating the caller's object must not retarget A.
  const A = await open(t, factory, a.cache), B = await open(t, createArchive(b), b.cache);
  const allA = [...local('A'), 'A-peer'], allB = local('B');
  await Promise.all([A.check(allA), B.check(allB)]);
  const inode = () => statSync(join(a.cache, 'local.jsonl')).ino;
  const cold = inode();
  await Promise.all([A.check(['A-pi'], undefined, true), B.check(['B-pi'], undefined, true)]);
  assert.equal(inode(), cold);
  for (const source of ['pi', 'claude', 'codex', 'opencode']) {
    const detail = name => [`${name}-${source}`, ...(source === 'pi' ? [`${name}-detail`] : [])];
    await Promise.all([A.check(detail('A'), key(source)), B.check(detail('B'), key(source))]);
  }
  await A.check(/not found/, key('pi', 'B'));
  await A.check(/original host/, 'remote:pi:x');

  const held = new DatabaseSync(join(a.cache, 'refresh.lock'));
  held.exec('BEGIN EXCLUSIVE');
  const release = () => { if (held.isOpen) held.close(); };
  t.signal.addEventListener('abort', release, { once: true });
  const started = once(process, 'worker');
  async function whileHeld() {
    try {
      const [worker] = await started;
      await once(worker, 'online');
      await B.check(allB);
    } finally {
      release();
    }
  }
  await Promise.all([whileHeld(), A.check(allA).then(() => assert(!held.isOpen))]);
  appendFileSync(join(a.pi, 'one.jsonl'), lines(message('A-appended', 'v')));
  peer(a.peer, 'A-replaced');
  await A.check([...local('A'), 'A-appended', 'A-replaced']);
  assert.notEqual(inode(), cold);
  writeFileSync(a.exclude, JSON.stringify({ sessions: ['pi:same', 'remote:pi:x'] }));
  const visible = local('A').filter(text => text !== 'A-pi');
  await A.check([...visible, 'A-replaced']); // Local exclusions don't scrub the import.
  await A.check(/not found/, key('pi'));
  writeFileSync(a.peer, '{');
  await A.check(/Invalid JSON in import\.jsonl at row 1/);
  rmSync(a.peer);
  await A.check(visible);
  assert(!existsSync(join(a.cache, 'global.jsonl')));
  writeFileSync(a.exclude, '{');
  await A.check(/rules\.json contains invalid JSON/);
  await A.check(/rules\.json contains invalid JSON/, key('claude'));
  rmSync(a.exclude);
  await A.check(/ENOENT/);
  await A.check(/ENOENT/, key('claude'));
  await A.close();
  await B.check(allB);
  await B.close();
  assert.match(readFileSync(join(b.cache, 'local.jsonl'), 'utf8'), /B-pi/);
});

test('narrowing a binding drops omitted sources and nested Pi sessions even before a refresh', async t => {
  const roots = seed('C');
  const { pi, cache } = roots;
  const all = await open(t, createArchive(roots), cache);
  await all.check(local('C'));
  await all.close();
  // Node's realpathSync(undefined) can resolve a literal cwd/undefined directory.
  const previous = process.cwd();
  process.chdir(cwd);
  t.after(() => process.chdir(previous));
  mkdirSync('undefined');
  writeFileSync('undefined/one.jsonl', lines({ type: 'user', sessionId: 'same', message: { role: 'user', content: 'ambient' } }));
  const flat = await open(t, createArchive({ pi, flat: true, cache }), cache);
  for (const source of ['claude', 'codex', 'opencode']) await flat.check(/not found/, key(source));
  await flat.check(/not found/, key('pi', 'C'));
  await flat.check(['C-pi']);
  await flat.close();
  const empty = await open(t, createArchive({ cache }), cache);
  await empty.check(/not found/, key('pi'));
  await empty.check([]);
  assert(!existsSync(join(cwd, 'pi-global-memory')));
});
