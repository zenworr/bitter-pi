import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { InMemoryCredentialStore } from '@earendil-works/pi-ai';
import { createAgentSession, createEventBus, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager,
} from '@earendil-works/pi-coding-agent';

const root = resolve(import.meta.dirname, '../..');
const consumer = join(root, 'test/events/consumer.ts');
const jobs = join(root, 'extensions/jobs.ts'), history = join(root, 'extensions/history.ts');

async function open(t, paths, file, eventBus = createEventBus()) {
  const cwd = mkdtempSync(join(tmpdir(), 'bitter-consumer-'));
  const previous = process.env.BITTER_EVENTS_FILE;
  if (file) process.env.BITTER_EVENTS_FILE = file;
  else delete process.env.BITTER_EVENTS_FILE;
  const settingsManager = SettingsManager.inMemory();
  const resourceLoader = new DefaultResourceLoader({ cwd, agentDir: cwd, settingsManager, eventBus, additionalExtensionPaths: paths,
    noExtensions: true, noSkills: true, noThemes: true, noContextFiles: true, noPromptTemplates: true });
  await resourceLoader.reload();
  assert.deepEqual(resourceLoader.getExtensions().errors, []);
  const modelRuntime = await ModelRuntime.create({ credentials: new InMemoryCredentialStore(), modelsPath: null, refreshOnCreate: false });
  const { session } = await createAgentSession({ cwd, agentDir: cwd, settingsManager, resourceLoader, modelRuntime,
    sessionManager: SessionManager.inMemory(cwd) });
  const errors = [];
  await session.bindExtensions({ onError: e => errors.push(e.error) });
  let closed = false;
  async function close() {
    if (closed) return;
    closed = true;
    await session.extensionRunner.emit({ type: 'session_shutdown', reason: 'quit' });
    session.dispose();
    assert.deepEqual(errors, []);
  }
  t.after(async () => {
    try { await close(); }
    finally {
      if (previous === undefined) delete process.env.BITTER_EVENTS_FILE;
      else process.env.BITTER_EVENTS_FILE = previous;
      rmSync(cwd, { force: true, recursive: true });
    }
  });
  return { cwd, session, close, id: session.sessionManager.getSessionId(),
    call: async (name, args = {}) => (await session.getToolDefinition(name).execute('test', args, undefined, undefined,
      session.extensionRunner.createToolContext('test'))).structuredContent };
}
function target(t) {
  const dir = mkdtempSync(join(tmpdir(), 'bitter-events-'));
  t.after(() => rmSync(dir, { force: true, recursive: true }));
  return join(dir, 'events.jsonl');
}
const read = file => readFileSync(file, 'utf8').trim().split('\n').map(line => JSON.parse(line));

for (const [order, paths] of [['first', [consumer, jobs, history]], ['last', [jobs, history, consumer]]]) {
  test(`a consumer loaded ${order} sees work cancelled by a reload, then one event per action`, async t => {
    const file = target(t);
    const { session, call, close, id: sessionId } = await open(t, paths, file);
    const running = await call('job_run', { command: 'sleep 60 # PRIVATE', label: 'PRIVATE' });
    await session.reload();
    const next = await call('job_run', { command: 'printf PRIVATE; exit 3' });
    await call('wait', { completionOf: next.id });
    const { count } = await call('history');
    await close();
    assert.doesNotMatch(readFileSync(file, 'utf8'), /PRIVATE/);
    const base = { sessionId, kind: 'bash', parentId: sessionId };
    assert.deepEqual(read(file).filter(row => row.event !== 'bitter-pi:jobs:changed'), [
      { event: 'bitter-pi:jobs:start', data: { ...base, id: running.id } },
      { event: 'bitter-pi:jobs:end', data: { ...base, id: running.id, reason: 'cancelled', exitCode: null, signal: 'SIGKILL' } },
      { event: 'bitter-pi:jobs:start', data: { ...base, id: next.id } },
      { event: 'bitter-pi:jobs:end', data: { ...base, id: next.id, reason: 'exit', exitCode: 3, signal: null } },
      { event: 'bitter-pi:history:exported', data: { sessionId, source: 'current', count } },
    ]);
  });
}

test('sessions sharing a bus record only their own work, and nothing without a file', async t => {
  const bus = createEventBus(), file = target(t);
  const silent = await open(t, [consumer, jobs], undefined, bus);
  const one = await open(t, [consumer, jobs], file, bus), two = await open(t, [consumer, jobs], file, bus);
  for (const s of [silent, one, two]) {
    const { id } = await s.call('job_run', { command: 'true' });
    await s.call('wait', { completionOf: id });
  }
  for (const s of [silent, one, two]) await s.close();
  assert.deepEqual(read(file).filter(row => row.event === 'bitter-pi:jobs:end').map(row => row.data.sessionId), [one.id, two.id]);
  for (const s of [silent, one, two]) assert.equal(existsSync(join(s.cwd, 'events.jsonl')), false);
});
