import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { InMemoryCredentialStore } from '@earendil-works/pi-ai';
import { createAgentSession, createCodemodeExtension, createEventBus, DefaultResourceLoader, ModelRuntime,
  SessionManager, SettingsManager } from '@earendil-works/pi-coding-agent';
import jobs from '../../extensions/jobs.ts';

// A second extension in a real Pi session. It sees only the public bus and is
// loaded again on reload, just like a downstream package.
async function open(t, eventBus = createEventBus()) {
  const cwd = mkdtempSync(join(tmpdir(), 'bitter-events-'));
  process.env.PI_CODING_AGENT_DIR = cwd;
  process.env.PI_OFFLINE = '1';
  const seen = [], errors = [];
  function consumer(pi) {
    for (const phase of ['start', 'end', 'changed']) pi.events.on(`bitter-pi:jobs:${phase}`, data => {
      let status;
      pi.events.emit('bitter-pi:jobs:status', { sessionId: data.sessionId, respond: s => { status = s; } });
      seen.push({ phase, data, status });
    });
  }
  const settingsManager = SettingsManager.inMemory({ defaultTools: ['+codemode'], cacheWarming: 'off' });
  const options = { cwd, agentDir: cwd, settingsManager };
  const resourceLoader = new DefaultResourceLoader({ ...options, eventBus, noExtensions: true, noSkills: true,
    noThemes: true, noContextFiles: true, noPromptTemplates: true,
    extensionFactories: [jobs, createCodemodeExtension({ mode: 'on', models: false }), consumer] });
  await resourceLoader.reload();
  const modelRuntime = await ModelRuntime.create({ credentials: new InMemoryCredentialStore(), modelsPath: null, refreshOnCreate: false });
  const { session } = await createAgentSession({ ...options, modelRuntime, resourceLoader, sessionManager: SessionManager.inMemory(cwd) });
  await session.bindExtensions({ onError: e => errors.push(e.error) });
  let disposed = false;
  function dispose() { disposed = true; session.dispose(); }
  t.after(async () => {
    if (!disposed) {
      await session.extensionRunner.emit({ type: 'session_shutdown', reason: 'quit' });
      dispose();
    }
    rmSync(cwd, { force: true, recursive: true });
  });
  // Hold automatic notices; there is no model to receive them.
  await session.extensionRunner.emit({ type: 'ui_prompt_start' });
  let serial = 0;
  async function call(name, args) {
    const id = 'test-' + ++serial;
    return (await session.getToolDefinition(name).execute(id, args, undefined, undefined,
      session.extensionRunner.createToolContext(id))).structuredContent;
  }
  const wait = async id => (await call('wait', { completionOf: id, timeout_ms: 10000 })).results[0];
  const run = async args => { const { id } = await call('job_run', args); await wait(id); return id; };
  const of = (id, phase) => seen.filter(e => e.phase === phase && e.data.id === id);
  const lifetimes = () => seen.filter(e => e.phase !== 'changed').map(e => e.phase);
  return { cwd, session, sessionId: session.sessionManager.getSessionId(), seen, errors, call, wait, run, of, lifetimes, dispose };
}

test('job lifetimes report each outcome once without private content', async t => {
  const { run, call, wait, of, seen, errors, sessionId } = await open(t);
  const secret = 'PRIVATE_VALUE';
  const cases = [
    [{ command: `printf ${secret}; exit 23`, label: secret, notify: true }, { reason: 'exit', exitCode: 23, signal: null }],
    [{ command: 'kill -TERM $$' }, { reason: 'signal', exitCode: null, signal: 'SIGTERM' }],
    [{ command: 'sleep 60', timeoutSeconds: 1 }, { reason: 'timeout', exitCode: null, signal: 'SIGKILL' }],
    [{ code: `return '${secret}'` }, { reason: 'completed', exitCode: null, signal: null }],
    [{ code: `throw Error('${secret}')` }, { reason: 'script_error', exitCode: null, signal: null }],
  ];
  for (const [args, outcome] of cases) {
    const id = await run(args);
    const identity = { sessionId, id, kind: args.code ? 'javascript' : 'bash', parentId: sessionId, parentInvocation: undefined };
    assert.deepEqual(of(id, 'start').map(e => e.data), [identity]);
    assert.deepEqual(of(id, 'end').map(e => e.data), [{ ...identity, ...outcome }]);
  }
  const { id } = await call('job_run', { command: 'sleep 60' });
  assert.equal(of(id, 'start').length, 1);
  await call('stop', { id });
  await wait(id);
  assert.deepEqual(of(id, 'end').map(e => e.data.reason), ['cancelled']);
  assert.doesNotMatch(JSON.stringify(seen), new RegExp(secret));
  assert.deepEqual(errors, []);
});

test('JavaScript setup and script failures agree across events, notices and collection', async t => {
  for (const [body, code, reason, error] of [
    [`throw Error('init broke');`, 'return 42', 'start_error', /init broke/],
    [`pi.on('session_start', () => { throw Error('bind broke'); });`, 'return 42', 'start_error', /session_start: bind broke/],
    [`pi.on('tool_execution_start', () => { throw Error('early broke'); });`, 'return 42', 'start_error', /tool_execution_start: early broke/],
    [`pi.on('tool_call', () => ({ block: true, reason: 'gate closed' }));`, 'return 42', 'start_error', /gate closed/],
    ['', `throw Error('script broke')`, 'script_error', /script broke/],
    [`pi.on('agent_end', () => { throw Error('late broke'); });`, 'return 42', 'script_error', /agent_end: late broke/],
  ]) {
    const { cwd, call, wait, of } = await open(t);
    mkdirSync(join(cwd, 'extensions'));
    writeFileSync(join(cwd, 'extensions/job.js'), `export default function(pi) { ${body} }`);
    const { id } = await call('job_run', { code, notify: true });
    const { message } = await call('wait', { messageFrom: id, timeout_ms: 10000 });
    assert.equal(message.completion.reason, reason, JSON.stringify(message));
    const row = await wait(id);
    assert.equal(row.reason, reason);
    assert.match(row.error, error);
    assert.equal(message.completion.error, row.error);
    if (reason === 'script_error') assert.match(row.output, code === 'return 42' ? /42$/ : /script broke/);
    assert.deepEqual(of(id, 'end').map(e => e.data.reason), [reason]);
  }
});

test('starts are synchronous and ends precede their aggregate change', async t => {
  const { run, call, wait, of, seen, sessionId } = await open(t);
  const { id } = await call('job_run', { command: 'true', notify: true });
  const [started] = of(id, 'start');
  assert.ok(started);
  await t.waitFor(() => assert.equal(of(id, 'end').length, 1));
  const [ended] = of(id, 'end');
  assert.equal(started.status.running, true);
  // The process is gone, but its notice still has to reach the model.
  assert.deepEqual(ended.status, { sessionId, running: false, busy: true, visibleCount: 1 });
  const end = seen.indexOf(ended);
  assert.ok(seen.indexOf(started) < end);
  await t.waitFor(() => assert.equal(seen.slice(end).find(e => e.phase === 'changed')?.data.running, false));

  // One of two jobs ends. The aggregate alone cannot identify it.
  const slow = await call('job_run', { command: 'sleep 60' });
  const fast = await run({ command: 'true' });
  assert.equal(of(fast, 'end')[0].status.running, true);
  assert.deepEqual(of(slow.id, 'end'), []);
  await call('stop', slow);
  await wait(slow.id);
});

test('rejected launches emit nothing and a throwing listener cannot affect a job', async t => {
  const bus = createEventBus();
  const { run, call, of, seen, errors, session } = await open(t, bus);
  const before = seen.length;
  for (const args of [{}, { command: ' ' }, { code: 'return 1', stdin: true }, { command: 'true', code: 'return 1' }])
    await assert.rejects(call('job_run', args));
  assert.equal(seen.length, before);
  const log = t.mock.method(console, 'error', () => {});
  for (const phase of ['start', 'end']) bus.on(`bitter-pi:jobs:${phase}`, () => { throw Error('listener'); });
  const id = await run({ command: 'true' });
  assert.equal(of(id, 'end')[0].data.exitCode, 0);
  assert.equal(log.mock.callCount(), 2);
  assert.deepEqual(errors, []);
});

test('listeners can mutate a payload, stop the job or dispose the session', async t => {
  const bus = createEventBus(), ends = [];
  let act;
  bus.on('bitter-pi:jobs:start', data => { const { id } = data; data.id = data.sessionId = 'changed'; return act?.(id); });
  bus.on('bitter-pi:jobs:end', data => ends.push(data));
  const { cwd, call, wait, sessionId, session, errors, dispose } = await open(t, bus);
  const jobs = [{ command: 'echo late > ran; sleep 60' }, { code: `await tools.sleep({ seconds: 60 })` }];
  act = id => call('stop', { id });
  for (const args of jobs) {
    const { id } = await call('job_run', args);
    assert.equal((await wait(id)).reason, 'cancelled');
    const { reason, ...end } = ends.pop();
    assert.deepEqual([end.id, end.sessionId, reason], [id, sessionId, 'cancelled']);
  }
  assert.deepEqual(ends, []);
  act = undefined;
  const log = t.mock.method(console, 'error', () => {});
  const rejections = [];
  const reject = e => rejections.push(e);
  process.on('unhandledRejection', reject);
  t.after(() => process.off('unhandledRejection', reject));
  // Dispose from the end listener: completion must still unwind cleanly.
  bus.on('bitter-pi:jobs:end', () => dispose());
  await call('job_run', { command: 'echo $$ > last', notify: true });
  await t.waitFor(() => assert.equal(ends.length, 1));
  await new Promise(resolve => setTimeout(resolve, 100));
  assert.ok(existsSync(join(cwd, 'last')));
  assert.equal(log.mock.callCount(), 0);
  assert.deepEqual([...errors, ...rejections], []);
  assert.throws(() => session.extensionRunner.createToolContext('x').cwd);
});

test('disposing the session from a start listener stops the job', async t => {
  const bus = createEventBus(), ends = [];
  const { cwd, call, dispose } = await open(t, bus);
  bus.on('bitter-pi:jobs:end', data => ends.push(data));
  bus.on('bitter-pi:jobs:start', () => dispose());
  const log = t.mock.method(console, 'error', () => {});
  await call('job_run', { command: 'sleep 1; touch survived' });
  await new Promise(resolve => setTimeout(resolve, 1500));
  assert.equal(existsSync(join(cwd, 'survived')), false);
  assert.deepEqual(ends, []);
  assert.equal(log.mock.callCount(), 0);
});

test('nested jobs name their immediate parent, which can end first', async t => {
  const { run, call, wait, of, seen, sessionId } = await open(t);
  const parent = await run({ code: `return (await tools.job_run({ command: 'until test -f release; do sleep .02; done' })).id` });
  const child = seen.find(e => e.phase === 'start' && e.data.parentId === parent).data.id;
  assert.equal(of(parent, 'end').length, 1);
  assert.deepEqual(of(child, 'end'), []);
  assert.deepEqual(of(child, 'start').map(e => e.data),
    [{ sessionId, id: child, kind: 'bash', parentId: parent, parentInvocation: undefined }]);
  await call('stop', { id: child });
  await wait(child);
  assert.equal(of(child, 'end')[0].data.parentId, parent);
});

test('a branch change ends hidden jobs', async t => {
  const { call, of, session } = await open(t);
  const base = session.sessionManager.appendCustomEntry('base', {});
  session.sessionManager.appendCustomEntry('anchor', {});
  const { id } = await call('job_run', { command: 'sleep 60', notify: true });
  await session.navigateTree(base);
  await t.waitFor(() => assert.deepEqual(of(id, 'end').map(e => e.data.reason), ['cancelled']));
  assert.deepEqual(of(id, 'end')[0].status.busy, false);
});

test('reload ends live jobs once, replays nothing and leaves one emitter', async t => {
  const { run, call, of, lifetimes, session, errors } = await open(t);
  const { id } = await call('job_run', { command: 'sleep 60' });
  await session.reload();
  assert.deepEqual(of(id, 'end').map(e => e.data.reason), ['cancelled']);
  assert.deepEqual(lifetimes(), ['start', 'end']);
  const next = await run({ command: 'true' });
  assert.deepEqual(lifetimes(), ['start', 'end', 'start', 'end']);
  assert.equal(of(next, 'start').length, 1);
  assert.deepEqual(errors, []);
});

test('SDK disposal stops a job without using the invalidated API', async t => {
  const bus = createEventBus(), ends = [];
  bus.on('bitter-pi:jobs:end', data => ends.push(data));
  const { cwd, call, dispose } = await open(t, bus);
  const { id } = await call('job_run', { command: 'echo $$ > pid; exec sleep 60' });
  await t.waitFor(() => assert.ok(existsSync(join(cwd, 'pid'))));
  const { outputFile } = await call('wait', { completionOf: id, timeout_ms: 0 }).then(r => r.results[0]);
  const log = t.mock.method(console, 'error', () => {});
  dispose();
  await t.waitFor(() => assert.ok(!existsSync(outputFile)));
  assert.deepEqual(ends, []);
  assert.equal(log.mock.callCount(), 0);
});

test('sessions sharing a bus stay distinguishable', async t => {
  const bus = createEventBus();
  const a = await open(t, bus), b = await open(t, bus);
  const id = await a.run({ command: 'true' });
  // Both consumers hear the shared bus; sessionId identifies the owner.
  for (const { of } of [a, b]) assert.deepEqual(of(id, 'end').map(e => e.data.sessionId), [a.sessionId]);
  assert.notEqual(a.sessionId, b.sessionId);
});
