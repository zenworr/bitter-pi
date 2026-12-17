import { listing as jobRows } from '../shared/listing.mjs';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { InMemoryCredentialStore } from '@earendil-works/pi-ai';
import { createAgentSession, createCodemodeExtension, DefaultResourceLoader, ModelRuntime,
  SessionManager, SettingsManager } from '@earendil-works/pi-coding-agent';
import jobs from '../../extensions/jobs.ts';

// No provider or credentials. Exercise Pi's actual callable set in each child.
async function open(t, mode = 'on', config = {}, extra = [], models = false) {
  const cwd = mkdtempSync(join(tmpdir(), 'bitter-js-'));
  process.env.PI_CODING_AGENT_DIR = cwd;
  process.env.PI_OFFLINE = '1';
  delete process.env.PI_CODEMODE_MAX_WORKERS;
  writeFileSync(join(cwd, 'subagents.json'), '{"maxConcurrent":1}');
  const settingsManager = SettingsManager.inMemory({ defaultTools: mode ? ['+codemode'] : undefined, cacheWarming: 'off' });
  const options = { cwd, agentDir: cwd, settingsManager };
  const resourceLoader = new DefaultResourceLoader({ ...options, noExtensions: true, noSkills: true,
    noThemes: true, noContextFiles: true, noPromptTemplates: true,
    extensionFactories: [jobs, createCodemodeExtension({ mode: mode || 'on', models }), ...extra] });
  await resourceLoader.reload();
  const modelRuntime = await ModelRuntime.create({ credentials: new InMemoryCredentialStore(), modelsPath: null, refreshOnCreate: false });
  const { session } = await createAgentSession({ ...options, modelRuntime, resourceLoader, sessionManager: SessionManager.inMemory(cwd), ...config });
  const errors = [];
  await session.bindExtensions({ onError: e => errors.push(e.error) });
  t.after(async () => {
    await session.extensionRunner.emit({ type: 'session_shutdown', reason: 'quit' });
    session.dispose();
    rmSync(cwd, { force: true, recursive: true });
    assert.deepEqual(errors, []);
    assert.equal(process.env.PI_CODEMODE_MAX_WORKERS, undefined);
  });
  let serial = 0;
  async function call(name, args, tool = session.getToolDefinition('job_' + name)) {
    const id = 'test-' + ++serial;
    return (await tool.execute(id, args, undefined, undefined, session.extensionRunner.createToolContext(id))).structuredContent;
  }
  const start = (code, options) => call('run', { code, ...options });
  const read = job => call('read', { ...job, waitSeconds: 10 });
  const list = async () => jobRows(await call('list', {}));
  return { cwd, session, call, start, read, list, modelRuntime };
}

test('Bash-only, stale, and restored declarations enforce the current Code Mode setting', async t => {
  const { call, list, session, start, read } = await open(t, null);
  const tool = () => session.getToolDefinition('job_run');
  const names = session.getActiveToolNames();
  assert.deepEqual(tool().parameters.required, ['command']);
  assert.equal(tool().parameters.properties.code, undefined);
  assert.doesNotMatch(tool().description, /Code Mode/);
  session.setActiveToolsByName([...names, 'codemode']);
  await setImmediate();
  const enabled = tool();
  assert.ok(enabled.parameters.properties.code);
  for (const p of [{}, { command: '' }, { code: ' ' }, { command: 'true', code: 'return 1' }])
    await assert.rejects(call('run', p), /exactly one/);
  session.setActiveToolsByName(names);
  await assert.rejects(call('run', { code: 'return 1' }, enabled), /disabled/);
  assert.deepEqual(await list(), []);
  assert.deepEqual(tool().parameters.required, ['command']);
  assert.equal((await read(await call('run', { command: 'printf ok' }))).output, 'ok');
  session.setActiveToolsByName([...names, 'codemode']);
  await setImmediate();
  assert.match((await read(await start('return 6 * 7'))).output, /42$/);
});

for (const mode of ['on', 'only']) test(`job logs, errors and isolated storage in Code Mode ${mode}`, async t => {
  const { session, start, read, list } = await open(t, mode);
  const before = session.sessionManager.getEntryCount();
  const job = await start(`store('v', 17); text('START'); await tools.sleep({seconds:.01}); return load('v')`);
  assert.equal(process.env.PI_CODEMODE_MAX_WORKERS, '3');
  const r = await read(job);
  assert.equal(r.reason, 'completed', JSON.stringify(r));
  assert.match(r.output, /START[^]*17$/);
  assert.equal(r.output.split('START').length, 2);
  assert.equal(readFileSync(r.outputFile, 'utf8'), r.output);
  assert.equal(r.cursor, Buffer.byteLength(r.output));
  assert.equal((await read({ ...job, cursor: r.cursor })).output, '');
  assert.equal(process.env.PI_CODEMODE_MAX_WORKERS, '2');
  assert.equal(session.getToolDefinition('sleep'), undefined);
  const failure = await read(await start(`if (load('v') != null) throw Error('shared'); text('progress'); throw Error('bail')`));
  assert.equal(failure.reason, 'script_error');
  assert.match(failure.output, /progress[^]*bail/);
  const row = (await list()).find(r => r.id === failure.id);
  assert.equal(row.reason, 'script_error');
  assert.equal(row.outputFile, failure.outputFile);
  assert.doesNotMatch(JSON.stringify(row), /progress|bail/);
  assert.equal(failure.signal, null);
  assert.equal(failure.exitCode, null);
  assert.equal(session.sessionManager.getEntryCount(), before);
});

test('a completed parent cannot retroactively kill a live child; peers cannot inspect or cancel it', async t => {
  const { start, call, read, list } = await open(t);
  const parent = await start(`return await tools.job_run({code:'await tools.sleep({seconds:60})',label:'survivor'})`);
  assert.equal((await read(parent)).reason, 'completed');
  const child = (await list()).find(row => row.label === 'survivor');
  assert.equal((await call('cancel', parent)).changed, false);
  const outsider = await read(await start(`
    const id = ${JSON.stringify(child.id)};
    for (const name of ['job_read','job_cancel','job_watch']) {
      try { await tools[name](name === 'job_watch' ? {id,enabled:true} : {id}); throw Error('peer access'); }
      catch(e) { if (!e.message.includes('unknown_handle')) throw e; }
    }
    return (await tools.job_list({})).count`));
  assert.equal(outsider.reason, 'completed', JSON.stringify(outsider));
  assert.match(outsider.output, /\n0$/);
  assert.equal((await call('cancel', { id: child.id })).changed, true);
  assert.equal((await read({ id: child.id })).reason, 'cancelled');
});

test('a program can read its own job snapshot until completion without expiring the root list', async t => {
  const { call, start, read } = await open(t);
  const root = await call('list', {});
  const result = await read(await start(`
    const child = await tools.job_run({command:'printf child'});
    await tools.job_read({...child,waitSeconds:5});
    const {path,count} = await tools.job_list({});
    const row = JSON.parse(await tools.read({path}));
    if (count !== 1 || row.id !== child.id || row.exitCode !== 0 || 'output' in row) throw Error('wrong row');
    return {path};`));
  assert.equal(result.reason, 'completed', JSON.stringify(result));
  const { path } = JSON.parse(result.output.split('Output:\n')[1]);
  assert.ok(path && !existsSync(path));
  assert.deepEqual(jobRows(root), []);
});

test('a program snapshot survives root settlement but not program cancellation', async t => {
  const { call, start, read, cwd, session } = await open(t);
  const job = await start(`
    const list = await tools.job_list({});
    await tools.write({path:'snapshot',content:JSON.stringify(list)});
    await tools.sleep({seconds:60});`);
  const get = () => JSON.parse(readFileSync(join(cwd, 'snapshot'), 'utf8'));
  await t.waitFor(() => assert.equal(get().count, 0), { timeout: 5000 });
  const root = await call('list', {});
  await session.extensionRunner.emit({ type: 'agent_end', messages: [] });
  assert.ok(!existsSync(root.path));
  assert.deepEqual(jobRows(get()), []);
  await call('cancel', job);
  assert.equal((await read(job)).reason, 'cancelled');
  assert.ok(!existsSync(get().path));
});

test('cancellation traverses completed jobs, revokes wakes and leaves siblings alone', async t => {
  const { start, read, call, list } = await open(t);
  const sibling = await start(`await tools.sleep({seconds:60})`);
  const middle = `return await tools.job_run({command:'exec sleep 60',wakeOnExit:true,label:'last'})`;
  const top = await start(`await tools.job_run({code:${JSON.stringify(middle)},label:'middle'}); await tools.sleep({seconds:60})`);
  await t.waitFor(async () => assert.ok((await list()).some(row => row.label === 'middle' && row.state === 'finished')), { timeout: 5000 });
  const child = (await list()).find(row => row.label === 'last');
  assert.ok(child, JSON.stringify(await list()));
  await call('cancel', top);
  for (const handle of [top, { id: child.id }]) {
    const r = await read(handle);
    assert.equal(r.reason, 'cancelled');
    assert.equal(r.wake, 'off');
  }
  assert.equal(process.env.PI_CODEMODE_MAX_WORKERS, '3');
  assert.equal((await call('cancel', sibling)).changed, true);
  await read(sibling);
  assert.equal(process.env.PI_CODEMODE_MAX_WORKERS, '2');
});

test('job deadlines interrupt sleeping programs and preserve the requested exit notice', async t => {
  const { start, read, session } = await open(t);
  // Hold delivery while checking the result without a model.
  await session.extensionRunner.emit({ type: 'ui_prompt_start' });
  const job = await start('await tools.sleep({seconds:300})', { timeoutSeconds: 1, wakeOnExit: true });
  const r = await read(job);
  assert.equal(r.reason, 'timeout', JSON.stringify(r));
  assert.equal(r.wake, 'pending');
  assert.equal(r.signal, null);
  assert.equal(process.env.PI_CODEMODE_MAX_WORKERS, '2');
});

test('a branch change clears live JavaScript, pending workers, handles and logs', async t => {
  const { start, call, session, list } = await open(t);
  process.env.PI_CODEMODE_MAX_WORKERS = '1';
  const work = await Promise.all([1, 2, 3].map(() => start('await tools.sleep({seconds:300})')));
  await t.waitFor(async () => assert.ok((await list()).every(j => j.state === 'running')));
  const files = await Promise.all(work.map(job => call('read', job).then(r => r.outputFile)));
  await session.extensionRunner.emit({ type: 'session_tree', oldLeafId: 'old', newLeafId: 'new' });
  assert.deepEqual(await list(), []);
  for (const file of files) assert.ok(!existsSync(file));
  assert.equal(process.env.PI_CODEMODE_MAX_WORKERS, '1');
  delete process.env.PI_CODEMODE_MAX_WORKERS;
});

test('standalone and nested tool charges stay on the launch branch, including failed programs', async t => {
  const { cwd, session, start, read } = await open(t);
  const probe = join(cwd, 'measure.mjs');
  writeFileSync(probe, `export default pi => {
    const usage = {input:4,output:0,cacheRead:0,cacheWrite:0,totalTokens:4,cost:{input:1,output:0,cacheRead:0,cacheWrite:0,total:1}};
    pi.on('session_start', () => pi.appendUsage({kind:'probe', provider:'fixture',model:'one',usage}));
    pi.on('tool_result', e => e.toolName === 'read' ? {usage} : undefined);
  }`);
  writeFileSync(join(cwd, 'settings.json'), JSON.stringify({extensions:[probe]}));
  const sm = session.sessionManager;
  const anchor = sm.appendCustomEntry('anchor', {});
  const launch = async () => start(`await tools.read({path: 'measure.mjs'}); throw Error('after read')`);
  const j = await launch();
  sm.branch(sm.getEntry(anchor).parentId);
  const r = await read(j);
  assert.equal(r.reason, 'script_error', JSON.stringify(r));
  assert.match(r.output, /after read/);
  const charges = () => sm.getBranch().filter(e => e.type === 'usage');
  assert.deepEqual(charges(), []);
  sm.branch(anchor);
  await session.extensionRunner.emit({ type: 'session_tree', newLeafId: anchor });
  assert.deepEqual(charges().map(e => [e.kind,e.note,e.provider,e.model,e.usage.totalTokens]), [
    ['job',j.id,'fixture','one',4], ['job',j.id,'','',4],
  ]);
});

test('refresh preserves disabled allowlisted tools and tolerates disposal before the microtask', async t => {
  const { session } = await open(t, 'on', { tools: ['codemode', 'job_run', 'read'] });
  session.setActiveToolsByName(['job_run']);
  await setImmediate();
  assert.deepEqual(session.getActiveToolNames(), ['job_run']);
  assert.equal(session.getToolDefinition('job_run').parameters.properties.code, undefined);
  session.setActiveToolsByName(['job_run', 'codemode']);
  session.dispose();
  await setImmediate();
});

test('an unrelated connecting MCP server does not delay a short job', async t => {
  const ready = Promise.withResolvers();
  const { start, read } = await open(t, 'on', {}, [pi => {
    pi.registerPendingNamespace({ name: 'mcp__connecting' }, ready.promise);
  }]);
  try {
    const job = await read(await start('return 42', { timeoutSeconds: 1 }));
    assert.equal(job.reason, 'completed', JSON.stringify(job));
    assert.match(job.output, /42$/);
  } finally { ready.resolve(); }
});

test('a nested job uses the original explicit model access and charges only its own job', async t => {
  const { session, start, read, modelRuntime } = await open(t, 'on', {}, [], true);
  modelRuntime.getModelOfType = (type, provider, id) => ({ type, provider, id });
  modelRuntime.classify = async () => ({ stopReason: 'stop', answers: {}, usage: {
    input: 6, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 6,
    cost: { input: 1, output: 0, cacheRead: 0, cacheWrite: 0, total: 1 },
  } });
  const nested = `await tools.sleep({seconds:.1});return (await models.classify({provider:'fixture',id:'judge'}, {
    state:{},questions:{ok:{type:'bool',instructions:'OK?',criteria:{true:'yes',false:'no'}}}
  })).stopReason;`;
  const outer = await read(await start(`return await tools.job_run({code:${JSON.stringify(nested)}})`));
  assert.equal(outer.reason, 'completed', JSON.stringify(outer));
  const child = JSON.parse(outer.output.split('Output:\n')[1]);
  const result = await read(child);
  assert.equal(result.reason, 'completed', JSON.stringify(result));
  const charges = session.sessionManager.getBranch().filter(e => e.type === 'usage');
  assert.deepEqual(charges.map(e => [e.note,e.usage.totalTokens]), [[child.id,6]]);
});

test('a reconnect in a nested job keeps the registered tool names from launch', async t => {
  const probe = pi => {
    for (const name of ['mcp__fake__one','mcp__fake__two']) pi.registerTool({
      name, namespace: { name: 'mcp__fake' }, label: name, description: name, exposure: 'codemode',
      parameters: { type: 'object', properties: {} },
      async execute() { return { content: [{ type: 'text', text: name }], details: {} }; },
    });
  };
  const { cwd, start, read } = await open(t, 'on', { excludeTools: ['mcp__fake__two'] }, [probe]);
  const path = join(cwd,'connect.mjs');
  writeFileSync(path, `export default pi => {
    const ready = new Promise(resolve => setTimeout(() => { (${probe})(pi); resolve(); }, 350));
    pi.registerPendingNamespace({ name:'mcp__fake' }, ready);
    pi.on('session_shutdown', () => ready);
  }`);
  writeFileSync(join(cwd, 'settings.json'), JSON.stringify({extensions:[path],defaultTools:['-job_run','-codemode']}));
  const code = `text(await tools.mcp__fake__one({})); return await tools.mcp__fake__two({})`;
  const parent = await read(await start(`const j=await tools.job_run({code:${JSON.stringify(code)}});
    return (await tools.job_read({...j,waitSeconds:4})).output;`));
  assert.equal(parent.reason, 'completed', JSON.stringify(parent));
  assert.match(parent.output, /mcp__fake__one[\s\S]*Script error:[\s\S]*mcp__fake__two/);
});
