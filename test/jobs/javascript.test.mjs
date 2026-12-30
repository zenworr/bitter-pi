import { listing as jobRows } from '../shared/listing.mjs';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { InMemoryCredentialStore } from '@earendil-works/pi-ai';
import { createAgentSession, createCodemodeExtension, createEventBus, DefaultResourceLoader, ModelRuntime,
  SessionManager, SettingsManager } from '@earendil-works/pi-coding-agent';
import jobs, { createJobCodemode } from '../../extensions/jobs.ts';
import { cancelTree } from '../../src/shared/mail.ts';

// No provider or credentials. Exercise Pi's actual callable set in each child.
async function open(t, mode = 'on', config = {}, extra = [], models = false, paths = []) {
  const cwd = mkdtempSync(join(tmpdir(), 'bitter-js-'));
  process.env.PI_CODING_AGENT_DIR = cwd;
  process.env.PI_OFFLINE = '1';
  delete process.env.PI_CODEMODE_MAX_WORKERS;
  writeFileSync(join(cwd, 'subagents.json'), '{"maxConcurrent":1}');
  const settingsManager = SettingsManager.inMemory({ defaultTools: mode ? ['+codemode'] : undefined, cacheWarming: 'off' });
  const options = { cwd, agentDir: cwd, settingsManager };
  const events = createEventBus();
  const driver = mode === 'builtin' ? { name: 'codemode', builtin: true, replaceable: true, factory: createCodemodeExtension() }
    : mode === 'foreign' ? foreign : createJobCodemode({ mode: mode || 'on', models });
  const resourceLoader = new DefaultResourceLoader({ ...options, eventBus: events, noExtensions: true, noSkills: true,
    noThemes: true, noContextFiles: true, noPromptTemplates: true,
    additionalExtensionPaths: mode === 'builtin' ? ['builtin:codemode'] : paths,
    extensionFactories: [...(paths.length ? [] : [jobs]), driver, ...extra] });
  await resourceLoader.reload();
  const modelRuntime = await ModelRuntime.create({ credentials: new InMemoryCredentialStore(), modelsPath: null, refreshOnCreate: false });
  const { session } = await createAgentSession({ ...options, modelRuntime, resourceLoader, sessionManager: SessionManager.inMemory(cwd), ...config });
  const errors = [];
  await session.bindExtensions({ onError: e => errors.push(e.error) });
  t.after(async () => {
    await session.extensionRunner.emit({ type: 'session_shutdown', reason: 'quit' });
    session.dispose();
    await modelRuntime.dispose();
    rmSync(cwd, { force: true, recursive: true });
    assert.deepEqual(errors, []);
    assert.equal(process.env.PI_CODEMODE_MAX_WORKERS, undefined);
  });
  let serial = 0;
  async function call(name, args, tool = session.getToolDefinition(name)) {
    const id = 'test-' + ++serial;
    return (await tool.execute(id, args, undefined, undefined, session.extensionRunner.createToolContext(id))).structuredContent;
  }
  const start = (code, options) => call('job_run', { code, ...options });
  const read = async job => (await call('wait', { completionOf: job.id, timeout_ms: 10000 })).results[0];
  const list = async () => jobRows(await call('processes', {})).filter(r => r.kind !== 'session');
  // Observe the actual end event, not the process-wide worker setting. The
  // wait tool may be unavailable while a branch change is in progress.
  const ended = Promise.withResolvers();
  events.on('bitter-pi:jobs:end', ended.resolve);
  return { cwd, session, call, start, read, list, modelRuntime, events, firstEnd: ended.promise };
}

function foreign(pi) {
  pi.registerTool({ name: 'codemode', label: 'Coverage', description: 'Run JavaScript in a sandbox report',
    parameters: { type: 'object', properties: {} }, reachesTools: () => false, execute: async () => ({ content: [] }) });
}

test('the stock terminal built-in keeps Pi’s default model grant', async t => {
  const { start, read } = await open(t, 'builtin');
  const job = await read(await start('return typeof models'));
  assert.equal(job.reason, 'completed', JSON.stringify(job));
  assert.match(job.output, /object$/);
});

test('an active namesake cannot expose or start JavaScript jobs', async t => {
  const { session, start, list } = await open(t, 'foreign');
  assert.ok(session.getActiveToolNames().includes('codemode'));
  assert.deepEqual(session.getToolDefinition('job_run').parameters.required, ['command']);
  await assert.rejects(start('return 42'), /disabled/);
  assert.deepEqual(await list(), []);
});

test('Bash-only, stale, and restored declarations enforce the current Code Mode setting', async t => {
  const { call, list, session, start, read } = await open(t, null);
  const tool = () => session.getToolDefinition('job_run');
  const names = session.getActiveToolNames();
  assert.deepEqual(tool().parameters.required, ['command']);
  assert.equal(tool().parameters.properties.code, undefined);
  const command = tool().parameters.properties.command.description;
  assert.match(command, /Bash from PATH.*Ignores shellPath and shellCommandPrefix/);
  assert.doesNotMatch(tool().description, /Code Mode/);
  assert.match(tool().description, /Print and JSON runs don't wait/);
  session.setActiveToolsByName([...names, 'codemode']);
  await setImmediate();
  const enabled = tool();
  assert.ok(enabled.parameters.properties.code);
  assert.equal(enabled.parameters.properties.command.description, command);
  assert.match(enabled.description, /Print and JSON runs don't wait/);
  await assert.rejects(start('return 1', { stdin: true }), /stdin/);
  for (const p of [{}, { command: '' }, { code: ' ' }, { command: 'true', code: 'return 1' }])
    await assert.rejects(call('job_run', p), /exactly one/);
  session.setActiveToolsByName(names);
  await assert.rejects(call('job_run', { code: 'return 1' }, enabled), /disabled/);
  assert.deepEqual(await list(), []);
  assert.deepEqual(tool().parameters.required, ['command']);
  assert.equal((await read(await call('job_run', { command: 'printf ok' }))).output, 'ok');
  session.setActiveToolsByName([...names, 'codemode']);
  await setImmediate();
  assert.match((await read(await start('return 6 * 7', { stdin: false }))).output, /42$/);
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
  assert.equal(r.bytes, Buffer.byteLength(r.output));
  assert.equal((await read(job)).output, r.output);
  assert.equal(process.env.PI_CODEMODE_MAX_WORKERS, '2');
  assert.equal(session.getToolDefinition('sleep'), undefined);
  const failure = await read(await start(`if (load('v') != null) throw Error('shared'); text('progress'); throw Error('bail')`));
  assert.equal(failure.reason, 'script_error');
  assert.match(failure.output, /progress[^]*bail/);
  const row = (await list()).find(r => r.id === failure.id);
  assert.equal(row.reason, 'script_error');
  assert.equal(row.outputFile, failure.outputFile);
  assert.match(row.error, /bail/);
  assert.equal(row.output, undefined);
  assert.equal(failure.signal, null);
  assert.equal(failure.exitCode, null);
  assert.equal(session.sessionManager.getEntryCount(), before);
});

test('a completed parent cannot retroactively kill a live child; peers cannot inspect or cancel it', async t => {
  const { start, call, read, list } = await open(t);
  const parent = await start(`return await tools.job_run({code:'await tools.sleep({seconds:60})',label:'survivor'})`);
  assert.equal((await read(parent)).reason, 'completed');
  const child = (await list()).find(row => row.name === 'survivor');
  assert.deepEqual(await call('stop', parent), parent);
  const outsider = await read(await start(`
    const id = ${JSON.stringify(child.id)};
    for (const action of [() => tools.wait({completionOf:id, timeout_ms:0}), () => tools.stop({id})]) {
      try { await action(); throw Error('peer access'); }
      catch(e) { if (!e.message.includes('uncontrolled')) throw e; }
    }
    const {path}=await tools.processes();
    const rows=(await tools.read({path})).trim().split('\\n').map(JSON.parse);
    return rows.find(r=>r.id===id);`));
  assert.equal(outsider.reason, 'completed', JSON.stringify(outsider));
  assert.match(outsider.output, /survivor/);
  assert.doesNotMatch(outsider.output, /outputFile|cwd/);
  assert.deepEqual(await call('stop', {id:child.id}), {id:child.id});
  assert.equal((await read({ id: child.id })).reason, 'cancelled');
});

test('a program can read its own job snapshot until completion without expiring the root list', async t => {
  const { call, start, read } = await open(t);
  const root = await call('processes', {});
  const result = await read(await start(`
    const child = await tools.job_run({command:'printf child'});
    await tools.wait({completionOf:child.id});
    const {path,count} = await tools.processes();
    const row = (await tools.read({path})).trim().split('\\n').map(JSON.parse).find(r=>r.id===child.id);
    if (count !== 3 || row.id !== child.id || row.exitCode !== 0 || 'output' in row) throw Error('wrong row');
    return {path};`));
  assert.equal(result.reason, 'completed', JSON.stringify(result));
  const { path } = JSON.parse(result.output.split('Output:\n')[1]);
  assert.ok(path && !existsSync(path));
  assert.equal(jobRows(root)[0].id, root.self);
});

test('a program snapshot survives root settlement but not program cancellation', async t => {
  const { call, start, read, cwd, session } = await open(t);
  const job = await start(`
    const list = await tools.processes();
    await tools.write({path:'snapshot',content:JSON.stringify(list)});
    await tools.sleep({seconds:60});`);
  const get = () => JSON.parse(readFileSync(join(cwd, 'snapshot'), 'utf8'));
  await t.waitFor(() => assert.equal(get().count, 2), { timeout: 5000 });
  const root = await call('processes', {});
  await session.extensionRunner.emit({ type: 'agent_end', messages: [] });
  assert.ok(existsSync(root.path));
  await session.extensionRunner.emit({ type: 'agent_settled', messages: [] });
  assert.ok(!existsSync(root.path));
  assert.ok(jobRows(get()).some(row => row.id === job.id));
  await call('stop', job);
  assert.equal((await read(job)).reason, 'cancelled');
  assert.ok(!existsSync(get().path));
});

test('cancellation traverses completed jobs, revokes wakes and leaves siblings alone', async t => {
  const { start, read, call, list } = await open(t);
  const sibling = await start(`await tools.sleep({seconds:60})`);
  const middle = `return await tools.job_run({command:'exec sleep 60',notify:true,label:'last'})`;
  const top = await start(`await tools.job_run({code:${JSON.stringify(middle)},label:'middle'}); await tools.sleep({seconds:60})`);
  await t.waitFor(async () => assert.ok((await list()).some(row => row.name === 'middle' && row.state === 'finished')), { timeout: 5000 });
  const child = (await list()).find(row => row.name === 'last');
  assert.ok(child, JSON.stringify(await list()));
  await call('stop', top);
  for (const handle of [top, { id: child.id }]) {
    const r = await read(handle);
    assert.equal(r.reason, 'cancelled');
    assert.equal(r.notice, 'off');
  }
  assert.equal(process.env.PI_CODEMODE_MAX_WORKERS, '3');
  assert.deepEqual(await call('stop', sibling), sibling);
  await read(sibling);
  assert.equal(process.env.PI_CODEMODE_MAX_WORKERS, '2');
});

test('stopping a program retains emitted text and the saved image reference', async t => {
  const { start, read, call, cwd } = await open(t);
  const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
  const job = await start(`
    text('before stop');
    image({type:'image', mimeType:'image/png', data:'${png}'});
    await tools.write({path:'ready', content:'ready'});
    await tools.sleep({seconds:60});`);
  await t.waitFor(() => assert.ok(existsSync(join(cwd, 'ready'))), { timeout: 5000 });
  await call('stop', job);
  const r = await read(job);
  assert.equal(r.state, 'finished');
  assert.equal(r.reason, 'cancelled');
  assert.match(r.output, /before stop/);
  assert.equal(readFileSync(r.outputFile, 'utf8'), r.output);
  assert.equal(r.bytes, Buffer.byteLength(r.output));
  assert.equal(r.outputIncomplete, false);
  const image = r.output.match(/Image saved to (.+?) \(image/)[1];
  t.after(() => rmSync(image, { force: true }));
  assert.equal(readFileSync(image, 'base64'), png);
});

test('job deadlines interrupt sleeping programs and preserve the requested exit notice', async t => {
  const { start, read, session, call } = await open(t);
  // Hold delivery while checking the result without a model.
  await session.extensionRunner.emit({ type: 'ui_prompt_start' });
  const job = await start(`text('before deadline'); await tools.sleep({seconds:300})`, { timeoutSeconds: 2, notify: true });
  const answer = await call('wait', {messageFrom:job.id});
  assert.equal(answer.message.completion.reason, 'timeout');
  const r = await read(job);
  assert.equal(r.reason, 'timeout', JSON.stringify(r));
  assert.equal(r.state, 'finished');
  assert.match(r.output, /before deadline/);
  assert.equal(readFileSync(r.outputFile, 'utf8'), r.output);
  assert.equal(r.notice, 'sent');
  assert.equal(r.signal, null);
  assert.equal(process.env.PI_CODEMODE_MAX_WORKERS, '2');
});

test('a cleanup error stays on the job without keeping maintenance busy after delivery', async t => {
  const { cwd, session, start, read, list, call, events } = await open(t);
  const busy = () => {
    let status;
    events.emit('bitter-pi:jobs:status', { sessionId: session.sessionManager.getSessionId(), respond: s => { status = s; } });
    return status.busy;
  };
  const probe = join(cwd, 'cleanup.mjs');
  writeFileSync(probe, `export default pi => { pi.on('session_shutdown', () => { throw Error('fixture cleanup failed'); }); }`);
  writeFileSync(join(cwd, 'settings.json'), JSON.stringify({ extensions: [probe] }));
  await session.extensionRunner.emit({ type: 'ui_prompt_start' });
  const job = await start('return 42', { notify: true });
  assert.equal(busy(), true);
  await t.waitFor(async () => assert.equal((await list())[0].notice, 'pending'));
  assert.equal(busy(), true);
  const result = await read(job);
  assert.equal(result.reason, 'cleanup_error');
  assert.match(result.error, /fixture cleanup failed/);
  assert.equal(busy(), false);

  // Stop a live program whose shutdown hook fails. Keep both facts, and
  // deliver them to the selective reader rather than closing it early.
  let hub;
  events.emit('bitter-pi:processes', { manager: session.sessionManager, accept: value => { hub = value; } });
  const stopped = await start(`await tools.send({to:'${hub.root.id}',input:'ready'}); await tools.sleep({seconds:60})`, { notify: true });
  const receive = () => call('wait', { messageFrom: stopped.id, timeout_ms: 5000 });
  assert.equal((await receive()).message.input, 'ready');
  const notice = receive();
  cancelTree(hub.lookup(stopped.id, hub.root).line, 'user');
  for (const row of [(await notice).message.completion, await read(stopped)]) {
    assert.equal(row.stopReason, 'user');
    assert.equal(row.reason, 'cleanup_error');
    assert.match(row.error, /fixture cleanup failed/);
  }
  assert.equal(busy(), false);
  const stderr = t.mock.method(process.stderr, 'write', () => true);
  await session.extensionRunner.emit({ type: 'session_shutdown', reason: 'quit' });
  assert.deepEqual(stderr.mock.calls.map(c => c.arguments[0]), ['Bitter Pi: A job may still be running. Check the computer running Pi for commands the job started.\n']);
});

test('a branch change clears live JavaScript, pending workers, handles and logs', async t => {
  const { start, call, session, list } = await open(t);
  process.env.PI_CODEMODE_MAX_WORKERS = '1';
  const first=session.sessionManager.appendCustomEntry('before', {});
  session.sessionManager.appendCustomEntry('launch', {});
  const work = await Promise.all([1, 2, 3].map(() => start('await tools.sleep({seconds:300})')));
  await t.waitFor(async () => assert.ok((await list()).every(j => j.state === 'running')));
  const files = (await list()).map(r=>r.outputFile);
  session.sessionManager.branch(first);
  await session.extensionRunner.emit({ type: 'session_tree', oldLeafId: 'old', newLeafId: 'new' });
  assert.deepEqual(await list(), []);
  for (const file of files) assert.ok(!existsSync(file));
  assert.equal(process.env.PI_CODEMODE_MAX_WORKERS, '1');
  delete process.env.PI_CODEMODE_MAX_WORKERS;
});

async function failingMeter(t, cleanup = false) {
  const f = await open(t);
  const probe = join(f.cwd, 'meter.mjs');
  writeFileSync(probe, `export default pi => {
    const usage = {input:4,output:0,cacheRead:0,cacheWrite:0,totalTokens:4,cost:{input:1,output:0,cacheRead:0,cacheWrite:0,total:1}};
    pi.on('session_start', () => {
      for (const model of ['one', 'two']) pi.appendUsage({kind:'probe', provider:'fixture', model, usage});
    });
    if (${cleanup}) pi.on('session_shutdown', () => { throw Error('cleanup broke'); });
  }`);
  writeFileSync(join(f.cwd, 'settings.json'), JSON.stringify({extensions:[probe]}));
  const sm = f.session.sessionManager, append = sm.appendUsage.bind(sm);
  const attempts = [];
  t.mock.method(sm, 'appendUsage', (...args) => {
    const entry = append(...args);
    attempts.push(entry.model);
    if (attempts.length === 1) throw Error('ledger broke'); // The first write may already have committed.
    return entry;
  });
  return { ...f, sm, attempts };
}

for (const reason of ['completed', 'script_error', 'cleanup_error', 'cancelled'])
  test('recording usage cannot replace ' + reason, async t => {
    const { start, read, call, session, attempts } = await failingMeter(t, reason === 'cleanup_error');
    await session.extensionRunner.emit({ type: 'ui_prompt_start' });
    const code = reason === 'cancelled' ? "await tools.send({to:'" + session.sessionManager.getSessionId() + "',input:'ready'}); await tools.sleep({seconds:60})"
      : reason === 'script_error' ? "throw Error('script broke')" : 'return 42';
    const job = await start("text('evidence'); " + code, { notify: true });
    if (reason === 'cancelled') {
      assert.equal((await call('wait', { messageFrom: job.id, timeout_ms: 5000 })).message.input, 'ready');
      await call('stop', job);
    }
    const notice = reason === 'cancelled' ? undefined : (await call('wait', { messageFrom: job.id, timeout_ms: 5000 })).message.completion;
    const result = await read(job);
    assert.equal(result.reason, reason, JSON.stringify(result));
    if (notice) assert.deepEqual([notice.reason, notice.error], [reason, result.error]);
    assert.match(result.output, /evidence/);
    assert.equal(process.env.PI_CODEMODE_MAX_WORKERS, '2');
    if (reason === 'script_error') assert.match(result.error, /script broke/);
    if (reason === 'cleanup_error') {
      assert.match(result.error, /cleanup broke/);
      const stderr = t.mock.method(process.stderr, 'write', () => true);
      await session.extensionRunner.emit({ type: 'session_shutdown', reason: 'quit' });
      assert.match(stderr.mock.calls[0].arguments[0], /job may still be running/);
    }
    assert.match(result.error, /model usage was recorded: ledger broke/);
    assert.deepEqual(attempts, ['one', 'two']);
  });

test('parked usage failure does not interrupt branch cleanup or replay an append', async t => {
  const { cwd, sm, session, start, read, attempts, firstEnd } = await failingMeter(t);
  const base = sm.appendCustomEntry('base', {}), anchor = sm.appendCustomEntry('anchor', {});
  const job = await start('return 42');
  await session.extensionRunner.emit({ type: 'session_before_tree', preparation: { oldLeafId: anchor } });
  sm.branch(base);
  assert.equal((await firstEnd).id, job.id);
  assert.deepEqual(attempts, []);
  await session.extensionRunner.emit({ type: 'session_tree', newLeafId: base });
  sm.appendCustomEntry('other', {});
  writeFileSync(join(cwd, 'settings.json'), '{}');
  const other = await read(await start('return 1'));
  sm.branch(anchor);
  const stderr = t.mock.method(process.stderr, 'write', () => true);
  await session.extensionRunner.emit({ type: 'session_tree', newLeafId: anchor });
  assert.ok(!existsSync(other.outputFile));
  assert.match(stderr.mock.calls.map(c => c.arguments[0]).join(''), /model usage was recorded: ledger broke/);
  await session.extensionRunner.emit({ type: 'session_tree', newLeafId: anchor });
  assert.deepEqual(attempts, ['one', 'two']);
  assert.ok(stderr.mock.calls[0].arguments[0].includes(job.id));
});

test('standalone and nested tool charges stay on the launch branch, including failed programs', { timeout: 10000 }, async t => {
  const { cwd, session, start, read, firstEnd } = await open(t);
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
  await session.extensionRunner.emit({ type: 'session_before_tree', preparation: {oldLeafId:anchor} });
  sm.branch(sm.getEntry(anchor).parentId);
  assert.equal((await firstEnd).id, j.id);
  const charges = () => sm.getBranch().filter(e => e.type === 'usage');
  assert.deepEqual(charges(), []);
  sm.branch(anchor);
  await session.extensionRunner.emit({ type: 'session_tree', newLeafId: anchor });
  const r = await read(j);
  assert.equal(r.reason, 'script_error', JSON.stringify(r));
  assert.match(r.output, /after read/);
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

// The Agents SDK suite loads Agents first. Exercise the reverse order here.
async function withAgents(t, extra = []) {
  let fleet;
  const paths = ['jobs', 'agents'].map(name => join(import.meta.dirname, `../../extensions/${name}.ts`));
  const sdk = await open(t, 'on', {}, extra, false, paths);
  sdk.events.emit('bitter-pi:processes', { manager: sdk.session.sessionManager, accept: hub => { fleet = hub.agents; } });
  return { ...sdk, fleet };
}

test('nested programs preserve launch instructions, guidelines and effective built-ins for the agent owner', async t => {
  const guidelines = ['Creator guideline.'];
  const delegate = { name: 'probe', label: 'Probe', description: 'Fixture delegate', promptGuidelines: guidelines,
    parameters: { type: 'object', properties: {} }, execute: async () => ({ content: [] }) };
  const { session, read, fleet } = await withAgents(t, [pi => {
    pi.registerTool(delegate);
    pi.registerTool({ ...delegate, name: 'find', exposure: 'model-only' });
    pi.registerTool({ ...delegate, name: 'ls', exposure: 'codemode' });
  }]);
  session.setActiveToolsByName(['job_run', 'agent_run', 'codemode', 'read', 'find']);
  const owners = t.mock.method(fleet, 'program');
  const ctx = session.extensionRunner.createToolContext('launch');
  const tool = session.getToolDefinition('job_run');
  const code = `if (ALL_TOOLS.some(t => t.name === 'find')) throw Error('promoted model-only');
    return await tools.job_run({code:'return 42'})`;
  const accepted = await tool.execute('launch', { code },
    undefined, undefined, Object.create(ctx, { getSystemPrompt: { value: () => 'Creator only.' } }));
  session.setActiveToolsByName(['job_run', 'agent_run', 'codemode', 'write']);
  guidelines[0] = 'Later guideline.';
  const outer = await read(accepted.structuredContent);
  const nested = await read(JSON.parse(outer.output.split('Output:\n')[1]));
  assert.equal(nested.reason, 'completed', JSON.stringify(nested));
  const snapshots = owners.mock.calls.map(call => call.arguments[1]);
  assert.equal(snapshots.length, 2);
  assert.equal(snapshots[0].prompt, 'Creator only.');
  assert.deepEqual(snapshots[0].tools.find(t => t.name === 'probe'), { name: 'probe', promptGuidelines: ['Creator guideline.'] });
  assert.ok(snapshots[0].tools.every(t => t.promptGuidelines?.length));
  assert.deepEqual(snapshots[0].builtins, ['read', 'find', 'ls']);
  assert.deepEqual(snapshots[1], snapshots[0]);
});

test('a failed program startup closes its agent owner; deselecting delegation creates none', async t => {
  const { cwd, session, start, read, fleet } = await withAgents(t);
  const program = fleet.program;
  let close;
  const owners = t.mock.method(fleet, 'program', function (...args) {
    const owner = program.apply(this, args);
    close = t.mock.method(owner, 'close');
    return owner;
  });
  const fixture = join(cwd, 'fail.mjs');
  writeFileSync(fixture, `export default pi => { pi.on('session_start', () => { throw Error('fixture start failed'); }); }`);
  writeFileSync(join(cwd, 'settings.json'), JSON.stringify({ extensions: [fixture] }));
  const failure = await read(await start('return 42'));
  assert.equal(failure.reason, 'start_error', JSON.stringify(failure));
  assert.match(failure.error, /fixture start failed/);
  assert.equal(close.mock.callCount(), 1);
  writeFileSync(join(cwd, 'settings.json'), '{}');
  session.setActiveToolsByName(session.getActiveToolNames().filter(name => name !== 'agent_run'));
  const next = await read(await start('return 42'));
  assert.equal(next.reason, 'completed', JSON.stringify(next));
  assert.equal(owners.mock.callCount(), 1);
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
    return (await tools.wait({completionOf:j.id,timeout_ms:4000})).results[0].output;`));
  assert.equal(parent.reason, 'completed', JSON.stringify(parent));
  assert.match(parent.output, /mcp__fake__one[\s\S]*Script error:[\s\S]*mcp__fake__two/);
});

test('stopping a program withdraws unread child notices before the root can claim them', async t => {
  const { call, list, start, read } = await open(t);
  const parent = await start(`await tools.job_run({command:'printf child',notify:true}); await tools.wait({messageFrom:'${(await call('processes', {})).self}'})`);
  const child = async () => (await list()).find(r => r.kind === 'bash');
  await t.waitFor(async () => assert.equal((await child())?.notice, 'pending'));
  const waiting = call('wait', { timeout_ms: 150 });
  await call('stop', parent);
  assert.deepEqual(await waiting, { event: 'timeout' });
  assert.equal((await read(parent)).reason, 'cancelled');
  assert.equal((await child()).notice, 'off');
});

for (const action of ['reload', 'return']) test(`metered calls settling during ${action} charge their branch once`, async t => {
  const { session, start, modelRuntime, list, call, events, firstEnd } = await open(t, 'on', {}, [], true);
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  modelRuntime.getModelOfType = (type, provider, id) => ({ type, provider, id });
  modelRuntime.classify = async () => {
    entered.resolve();
    if (action === 'return') await release.promise;
    return { stopReason: 'stop', answers: {}, usage: {
      input: 6, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 6,
      cost: { input: 1, output: 0, cacheRead: 0, cacheWrite: 0, total: 1 },
    } };
  };
  const sm = session.sessionManager;
  const base = sm.appendCustomEntry('base', {}), anchor = sm.appendCustomEntry('anchor', {});
  const charges = () => sm.getBranch().filter(e => e.type === 'usage').map(e => [e.note,e.usage.totalTokens]);
  const { id } = await start(`await models.classify({provider:'fixture',id:'judge'}, {
    state:{},questions:{ok:{type:'bool',instructions:'OK?',criteria:{true:'yes',false:'no'}}}
  }); await tools.send({to:'${sm.getSessionId()}',input:'billed'}); await tools.sleep({seconds:20})`);
  if (action === 'reload') {
    assert.equal((await call('wait', { messageFrom: id, timeout_ms: 4000 })).message?.input, 'billed');
    await session.reload();
  } else {
    try {
      await entered.promise;
      await session.navigateTree(base);
      assert.deepEqual(charges(), []);
      let status;
      events.emit('bitter-pi:jobs:status', { sessionId: sm.getSessionId(), respond: s => { status = s; } });
      assert.equal(status.busy, true);
      assert.equal(status.running, true);
      assert.equal(status.visibleCount, 0);
      await session.navigateTree(anchor);
      assert.deepEqual(await list(), []);
    } finally { release.resolve(); }
  }
  assert.equal((await firstEnd).id, id);
  assert.deepEqual(charges(), [[id,6]]);
  assert.deepEqual(await list(), []);
});
