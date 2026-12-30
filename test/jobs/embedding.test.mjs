import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { InMemoryCredentialStore } from '@earendil-works/pi-ai';
import { createAgentSession, createCodemodeExtension, DefaultResourceLoader, ModelRuntime,
  SessionManager, SettingsManager } from '@earendil-works/pi-coding-agent';
import { createJobs } from '../../extensions/jobs.ts';

const workerLimit = 'PI_CODEMODE_MAX_WORKERS';
function workspace(t) {
  const cwd = mkdtempSync(join(tmpdir(), 'jobs-embed-'));
  const { env, argv } = process;
  process.env = { ...env, PI_CODING_AGENT_DIR: cwd, PI_OFFLINE: '1' };
  delete process.env[workerLimit];
  process.argv = [process.execPath, 'pi', '--exclude-tools', 'read', '--no-extensions'];
  writeFileSync(join(cwd, 'subagents.json'), '{"maxConcurrent":19}');
  t.after(() => {
    process.env = env;
    process.argv = argv;
    rmSync(cwd, { force: true, recursive: true });
  });
  return cwd;
}

function marker(name, value, exposure) {
  return { name, label: name, description: name, exposure, parameters: { type: 'object', properties: {} },
    async execute() { return { content: [{ type: 'text', text: value }], details: {} }; } };
}

async function open(t, cwd, owner, maxConcurrent, overrides = {}) {
  const agentDir = join(cwd, owner);
  mkdirSync(agentDir);
  const modelRuntime = await ModelRuntime.create({ credentials: new InMemoryCredentialStore(), modelsPath: null,
    refreshOnCreate: false, allowModelNetwork: false });
  const codemode = createCodemodeExtension({ models: false });
  const tools = pi => {
    pi.registerTool(marker('indirect', owner + '-indirect', 'codemode'));
    pi.registerTool(marker('deselected', 'unexpected'));
    pi.registerTool(marker('veto', 'unexpected'));
    pi.on('before_agent_start', (_, ctx) => {
      if (ctx.isProjectTrusted()) throw Error('SDK job inherited terminal project trust');
    });
  };
  const inputs = { agentDir, modelRuntime, profiles: new Map(), settings: { maxConcurrent },
    childExtensions: [codemode, tools], builtins: () => [marker('read', owner)], excludeTools: ['veto'], ...overrides };
  const jobs = createJobs(inputs);
  inputs.settings.maxConcurrent = 99;
  inputs.childExtensions.length = 0;
  inputs.excludeTools.length = 0;
  const settingsManager = SettingsManager.inMemory({ cacheWarming: 'off' });
  const resourceLoader = new DefaultResourceLoader({ cwd, agentDir, settingsManager, noExtensions: true,
    noSkills: true, noThemes: true, noPromptTemplates: true, noContextFiles: true,
    extensionFactories: [codemode, tools, jobs] });
  await resourceLoader.reload();
  assert.deepEqual(resourceLoader.getExtensions().errors, []);
  const { session } = await createAgentSession({ cwd, agentDir, modelRuntime, resourceLoader, settingsManager,
    sessionManager: SessionManager.inMemory(cwd), customTools: [marker('read', 'root')],
    noTools: 'builtin', tools: ['+codemode', '+read'] });
  let closed = false;
  async function close() {
    if (closed) return;
    closed = true;
    await session.extensionRunner.emit({ type: 'session_shutdown', reason: 'quit' });
    session.dispose();
    await modelRuntime.dispose();
  }
  t.after(close);
  const errors = [];
  await session.bindExtensions({ onError: e => errors.push(e.error) });
  assert.deepEqual(errors, []);
  const select = name => session.setActiveToolsByName(['job_run', 'wait', 'codemode', 'veto', name]);
  select('read');
  async function call(name, args) {
    const ctx = session.extensionRunner.createToolContext(name);
    return (await session.getToolDefinition(name).execute(name, args, undefined, undefined, ctx)).structuredContent;
  }
  const read = async ({ id }) => (await call('wait', { completionOf: id, timeout_ms: 10000 })).results[0];
  return { session, call, read, select, close };
}

test('same-cwd SDK controllers bind their own settings, child factories and callable launch snapshots', async t => {
  const cwd = workspace(t);
  const a = await open(t, cwd, 'A', 2);
  assert.equal(process.env[workerLimit], '3');
  const b = await open(t, cwd, 'B', 4);
  assert.equal(process.env[workerLimit], '5');
  await Promise.all([a, b].map(async (root, i) => {
    const schema = root.session.getToolDefinition('job_run').parameters;
    assert.deepEqual(schema.required, ['code']);
    assert.equal(schema.properties.command, undefined);
    assert.equal(schema.properties.stdin, undefined);
    await assert.rejects(root.call('job_run', { command: 'true' }), /code only/);
    const job = await root.call('job_run', { code: `
      if (typeof models !== 'undefined') throw Error('unexpected model access');
      const blocked = ALL_TOOLS.filter(t => ['bash', 'deselected', 'veto'].includes(t.name));
      if (blocked.length) throw Error(JSON.stringify(blocked));
      return [await tools.read({}), await tools.indirect({})];` });
    root.select('deselected');
    const result = await root.read(job);
    assert.equal(result.reason, 'completed', JSON.stringify(result));
    const owner = i ? 'B' : 'A';
    assert.match(result.output, new RegExp(`\\["${owner}","${owner}-indirect"\\]$`));
  }));
  await b.close();
  assert.equal(process.env[workerLimit], '3');
  await a.close();
  assert.equal(process.env[workerLimit], undefined);
});

test('SDK jobs reject a missing built-in before executing any code or falling back to Pi', async t => {
  const root = await open(t, workspace(t), 'missing', 1, { builtins: () => [] });
  const result = await root.read(await root.call('job_run', { code: 'return 42' }));
  assert.equal(result.reason, 'start_error');
  assert.match(result.error, /did not supply read/);
});

test('a failed SDK job binding shuts down before the synthetic turn or script can run', async t => {
  const calls = [];
  const root = await open(t, workspace(t), 'bad-bind', 1, { childExtensions: [pi => {
    pi.on('session_start', () => { throw Error('required binding failed'); });
    pi.on('before_agent_start', () => { calls.push('turn'); });
    pi.on('session_shutdown', () => { calls.push('close'); });
  }] });
  const result = await root.read(await root.call('job_run', { code: 'return 42' }));
  assert.equal(result.reason, 'start_error');
  assert.match(result.error, /required binding failed/);
  assert.deepEqual(calls, ['close']);
});

test('direct SDK disposal reports uncertain job cleanup once without a live UI', { timeout: 10000 }, async t => {
  const sleeping = Promise.withResolvers();
  const root = await open(t, workspace(t), 'dispose', 1, { childExtensions: [pi => {
    pi.on('tool_call', e => { if (e.toolName === 'sleep') sleeping.resolve(); });
    pi.on('session_shutdown', () => { throw Error('fixture cleanup failed'); });
  }] });
  await root.call('job_run', { code: 'await tools.sleep({seconds: 60})' });
  await sleeping.promise;
  const diagnostics = t.mock.method(console, 'error', () => {});
  root.session.dispose();
  await root.close(); // Join cleanup even when session_shutdown follows disposal.
  const warnings = diagnostics.mock.calls.filter(c => c.arguments.join(' ').includes('A job may still be running'));
  assert.equal(warnings.length, 1);
});
