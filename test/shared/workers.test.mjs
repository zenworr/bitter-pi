import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { cleanupSessionResources, InMemoryCredentialStore } from '@earendil-works/pi-ai';
import { createAgentSession, createBashToolDefinition, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager } from '@earendil-works/pi-coding-agent';
import { bashEnv, claimWorker, registerWorkers } from '../../src/shared/workers.ts';
import * as other from '../../src/shared/workers.ts?reload';

const variable = 'PI_CODEMODE_MAX_WORKERS';
process.env.PI_OFFLINE = '1';
function fixture(t) {
  const cwd = mkdtempSync(join(tmpdir(), 'bitter-workers-'));
  const agentDir = join(cwd, 'home'), projectDir = join(cwd, '.pi');
  mkdirSync(agentDir);
  mkdirSync(projectDir);
  process.env.PI_CODING_AGENT_DIR = agentDir;
  delete process.env[variable];
  t.after(() => rmSync(cwd, { force: true, recursive: true }));
  const write = (dir, maxConcurrent) => writeFileSync(join(dir, 'subagents.json'), JSON.stringify({ maxConcurrent }));
  function root(register = registerWorkers) {
    const handlers = {};
    register({ on(name, fn) { handlers[name] = fn; } });
    const stop = () => handlers.session_shutdown({ reason: 'reload' });
    t.after(stop);
    return { stop, start: (id, trusted) => handlers.session_start({}, {
      cwd, sessionManager: { getSessionId: () => id }, isProjectTrusted: () => trusted,
    }) };
  }
  return { cwd, agentDir, root, user: n => write(agentDir, n), project: n => write(projectDir, n) };
}

test('independent extension loads share the maximum active base and one allowance per job', t => {
  const { root, project } = fixture(t);
  const agents = root(), jobs = root(other.registerWorkers), second = root();
  assert.equal(process.env[variable], undefined);
  agents.start('main', true);
  jobs.start('main', true);
  assert.equal(process.env[variable], '11');
  const releases = [claimWorker(), other.claimWorker(), claimWorker()];
  for (const release of releases) t.after(release);
  assert.equal(process.env[variable], '14');
  project(1024);
  second.start('second', true);
  assert.equal(process.env[variable], '1028');
  releases[1]();
  releases[1]();
  assert.equal(process.env[variable], '1027');
  cleanupSessionResources('second');
  second.stop();
  agents.stop();
  assert.equal(process.env[variable], '13');
  releases[2]();
  jobs.stop(); // The last runner can still be cleaning up during reload.
  assert.equal(process.env[variable], '12');
  releases[0]();
  assert.equal(process.env[variable], undefined);
});

test('rebind replaces the old claim and reads only valid, trusted project limits', t => {
  const { root, user, project, cwd } = fixture(t);
  user(2);
  project(256);
  const session = root();
  session.start('first', false);
  assert.equal(process.env[variable], '3');
  session.start('next', true);
  cleanupSessionResources('first');
  assert.equal(process.env[variable], '257');
  project(1025);
  session.start('next', true);
  assert.equal(process.env[variable], '1026');
  project(Number.MAX_SAFE_INTEGER);
  session.start('next', true);
  const release = claimWorker();
  t.after(release);
  assert.equal(process.env[variable], '9007199254740993');
  release();
  project(2 ** 53);
  session.start('next', true);
  assert.equal(process.env[variable], '3');
  session.stop();
  const handlers = {};
  registerWorkers({ on(name, fn) { handlers[name] = fn; } });
  project(1);
  handlers.session_start({}, { cwd }); // Minimal tool host, no trust or SDK lifecycle methods.
  assert.equal(process.env[variable], '3');
  handlers.session_shutdown();
  assert.equal(process.env[variable], undefined);
});

test('an explicit environment wins on startup, during a job, across reloads and on final release', t => {
  const { root } = fixture(t);
  const first = root(), next = root(other.registerWorkers);
  const ctx = { sessionManager: SessionManager.inMemory() };
  process.env[variable] = '11'; // Even if identical to the computed ceiling.
  first.start('main');
  const release = claimWorker();
  t.after(release);
  first.stop();
  next.start('main');
  assert.equal(other.bashEnv(ctx)[variable], '11');
  delete process.env[variable];
  release();
  assert.equal(process.env[variable], '11');
  assert.equal(bashEnv(ctx)[variable], undefined);
  process.env[variable] = '7';
  assert.equal(bashEnv(ctx)[variable], '7');
  process.env[variable] = '11'; // No longer ours after observing a different host value.
  next.stop();
  assert.equal(process.env[variable], '11');
});

async function open({ cwd, agentDir }, extensions) {
  const settingsManager = SettingsManager.inMemory({}, { projectTrusted: true });
  const resourceLoader = new DefaultResourceLoader({
    cwd, agentDir, settingsManager, noExtensions: true, noSkills: true, noThemes: true, noContextFiles: true, noPromptTemplates: true,
    additionalExtensionPaths: extensions.map(name => join(import.meta.dirname, `../../extensions/${name}.ts`)),
  });
  await resourceLoader.reload();
  assert.deepEqual(resourceLoader.getExtensions().errors, []);
  const modelRuntime = await ModelRuntime.create({ credentials: new InMemoryCredentialStore(), modelsPath: null, refreshOnCreate: false });
  const { session } = await createAgentSession({ cwd, agentDir, modelRuntime, resourceLoader, settingsManager,
    sessionManager: SessionManager.inMemory(cwd) });
  return session;
}

for (const extensions of [[], ['agents'], ['jobs'], ['agents', 'jobs'], ['jobs', 'agents']]) {
  test(`SDK load, reload and disposal without shutdown: ${extensions.join('+') || 'neither'}`, async t => {
    const f = fixture(t);
    const session = await open(f, extensions);
    try {
      await session.bindExtensions({});
      assert.equal(process.env[variable], extensions.length ? '11' : undefined);
      f.project(1);
      await session.reload();
      assert.equal(process.env[variable], extensions.length ? '2' : undefined);
    } finally { session.dispose(); }
    assert.equal(process.env[variable], undefined);
  });
}

test('Bash inherits unrelated variables and explicit overrides but not the managed ceiling', async t => {
  const f = fixture(t);
  const session = await open(f, ['jobs']);
  try {
    await session.bindExtensions({});
    const call = async (name, args) => (await session.getToolDefinition(name).execute(name, args, undefined, undefined,
      session.extensionRunner.createToolContext(name))).structuredContent;
    async function spawn() {
      const command = 'printf "%s:%s" "${PI_CODEMODE_MAX_WORKERS-unset}" "$PI_CODING_AGENT_DIR"';
      const { id } = await call('job_run', { command });
      const result = (await call('wait', { completionOf: id, timeout_ms: 5000 })).results[0];
      assert.equal(result.exitCode, 0);
      return result.output;
    }
    assert.equal(await spawn(), `unset:${f.agentDir}`);
    assert.equal(process.env[variable], '11');
    process.env[variable] = '4';
    assert.equal(await spawn(), `4:${f.agentDir}`);
    const release = other.claimWorker();
    try { assert.equal(process.env[variable], '4'); } finally { release(); }
    await session.extensionRunner.emit({ type: 'session_shutdown', reason: 'quit' });
  } finally { session.dispose(); }
  assert.equal(process.env[variable], '4');
});

test('Bash jobs match Pi Bash PATH and session variables, replacing stale outer values', async t => {
  const { setup } = await import('../jobs/harness.mjs');
  const keys = ['PI_SESSION_ID', 'PI_SESSION_FILE', 'PI_PROVIDER', 'PI_MODEL', 'PI_REASONING_LEVEL'];
  const command = 'printf "%s\n" "$PATH" ' + keys.map(k => '"${' + k + '-unset}"').join(' ');
  const original = process.env;
  t.after(() => { process.env = original; });
  process.env = { ...original, ...Object.fromEntries(keys.map(k => [k, 'outer'])) };
  const { agentDir } = fixture(t);
  const p = await setup(t);
  const bash = createBashToolDefinition(p.cwd);
  for (const saved of [false, true]) {
    if (saved) {
      process.env.PATH += ':' + join(agentDir, 'bin');
      p.ctx.model = { provider: 'provider', id: 'model' };
      p.ctx.thinkingLevel = 'high';
      p.manager.getSessionFile = () => join(p.cwd, 'saved.jsonl');
    }
    const expected = await bash.execute('bash', { command }, undefined, undefined, p.ctx);
    const r = await p.end(await p.start(command));
    assert.equal(r.output, expected.structuredContent.output);
  }
});
