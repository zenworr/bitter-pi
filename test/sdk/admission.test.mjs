import assert from 'node:assert/strict';
import { join } from 'node:path';
import test from 'node:test';
import { createReadToolDefinition, SessionManager } from '@earendil-works/pi-coding-agent';
import { launch, open, workspace } from './fixture.mjs';

// Like a host command. Pi does not await entry_appended subscribers.
function call(root, name, args, signal) {
  const ctx = root.session.extensionRunner.createToolContext(name, signal);
  return root.session.getToolDefinition(name).execute(name, args, signal, undefined, ctx).then(r => r.structuredContent);
}
const start = (root, resume, signal) => call(root, 'agent_run', launch('leaf', { resume }), signal);
const wait = (root, ...ids) => call(root, 'wait', { completionOf: ids, timeout_ms: 5000 }).then(r => r.results);
const records = root => root.session.sessionManager.getBranch().filter(e => e.customType === 'subagents:record').map(e => e.data);
function onCheckpoint(root, callback) {
  const off = root.session.subscribe(({ type, entry }) => {
    if (type !== 'entry_appended' || entry.customType !== 'subagents:record' || entry.data.status !== 'queued') return;
    off();
    callback(entry);
  });
}

test('a reentrant launch observes the slot reserved by the first launch', { timeout: 10000 }, async t => {
  const release = Promise.withResolvers(), busy = Promise.withResolvers();
  t.signal.addEventListener('abort', () => release.resolve());
  const root = await open(t, { cwd: workspace(), settings: { maxConcurrent: 1 }, async respond() {
    busy.resolve(); await release.promise; return 'done';
  } });
  let inner;
  onCheckpoint(root, () => { inner = start(root); });
  try {
    const one = await start(root), two = await inner;
    assert.deepEqual([one.state, two.state], ['running', 'queued']);
    await busy.promise;
    assert.equal(root.requests.length, 1);
    release.resolve();
    assert.deepEqual((await wait(root, one.id, two.id)).map(r => r.result), ['done', 'done']);
    assert.equal(root.requests.length, 2);
  } finally { release.resolve(); }
});

test('a reentrant warm resume cannot accept the same invocation twice', async t => {
  const root = await open(t, { cwd: workspace(), respond: () => 'done' });
  const { id } = await start(root);
  await wait(root, id);
  let inner;
  onCheckpoint(root, () => { inner = start(root, id); });
  assert.equal((await start(root, id)).invocation, 2);
  await assert.rejects(inner, /still running/);
  assert.equal((await wait(root, id))[0].result, 'done');
  assert.equal(records(root).filter(r => r.invocation === 2 && r.status === 'queued').length, 1);
  assert.equal(root.requests.length, 2);
});

test('an idle menu reopening from disk can receive a concurrent request during prompt selection', async t => {
  const cwd = workspace(), dir = join(cwd, 'sessions');
  const options = { cwd, name: null, settings: { rememberAgents: true }, profiles: { leaf: { promptMode: 'append' } },
    respond: () => 'done', childExtensions: [] };
  const first = await open(t, { ...options, sessionManager: SessionManager.create(cwd, dir) });
  await first.prompt('seed');
  const { id } = await start(first);
  await wait(first, id);
  const file = first.session.sessionFile;
  await first.close();
  let inner;
  const root = await open(t, { ...options, sessionManager: SessionManager.open(file, dir), extensions: [pi => {
    pi.events.on('bitter-pi:system:policy', () => { inner = start(root, id); });
  }] });
  const runner = root.session.extensionRunner, ctx = runner.createCommandContext();
  await runner.getCommand('agents').handler('', { ...ctx, mode: 'rpc', hasUI: true, ui: { ...ctx.ui,
    select: async (_, choices) => choices.includes('Resume') ? 'Resume' : choices[0], editor: async () => 'follow up',
  } });
  await assert.rejects(inner, /still running/);
  assert.equal((await wait(root, id))[0].result, 'done');
  assert.equal(root.requests.filter(r => r.stage === 'leaf').length, 1);
});

test('a throwing subscriber leaves an uncertain record, not a worker or a hidden retry', async t => {
  const root = await open(t, { cwd: workspace(), settings: { maxConcurrent: 1 }, respond: () => 'done' });
  onCheckpoint(root, () => { throw Error('subscriber stopped'); });
  await assert.rejects(start(root), /not started.*confirm.*subscriber stopped/i);
  assert.deepEqual(root.events, []);
  assert.deepEqual(records(root).map(r => r.status), ['queued']);
  const next = await start(root);
  assert.equal(next.state, 'running');
  assert.equal((await wait(root, next.id))[0].result, 'done');
  assert.equal(root.requests.length, 1);
});

test('only reentrant requests defer and they recheck cancellation before accepting', async t => {
  const root = await open(t, { cwd: workspace(), selected: ['read'], builtins: cwd => [createReadToolDefinition(cwd)],
    respond: () => 'done' });
  const abort = new AbortController();
  let inner;
  onCheckpoint(root, () => {
    inner = start(root, undefined, abort.signal);
    abort.abort(Error('withdrawn'));
  });
  const outer = start(root);
  root.session.setActiveToolsByName(root.session.getActiveToolNames().filter(n => n !== 'read'));
  const receipt = await outer;
  assert.deepEqual(receipt.builtins, ['read']);
  await assert.rejects(inner, /withdrawn/);
  assert.equal((await wait(root, receipt.id))[0].result, 'done');
  assert.equal(root.requests.length, 1);
});

test('an application record appended by a subscriber is not the launch anchor', { timeout: 10000 }, async t => {
  const release = Promise.withResolvers(), busy = Promise.withResolvers();
  t.signal.addEventListener('abort', () => release.resolve());
  const root = await open(t, { cwd: workspace(), settings: { maxConcurrent: 1 }, async respond() {
    busy.resolve(); await release.promise; return 'done';
  } });
  try {
    await start(root);
    await busy.promise;
    let checkpoint;
    onCheckpoint(root, entry => {
      checkpoint = entry.id;
      root.session.sessionManager.appendCustomEntry('application:observed', entry.data);
    });
    const { id } = await start(root);
    await root.session.navigateTree(checkpoint);
    release.resolve();
    assert.equal((await wait(root, id))[0].result, 'done');
    assert.equal(root.requests.length, 2);
  } finally { release.resolve(); }
});

test('direct disposal while the launch record is being written rejects before dispatch', async t => {
  const root = await open(t, { cwd: workspace(), respond: () => 'unexpected' });
  onCheckpoint(root, () => root.session.dispose());
  await assert.rejects(start(root), /not started.*session closed/i);
  assert.deepEqual(root.events, []);
  assert.deepEqual(root.requests, []);
});

test('a start observer can stop the committed invocation before the first request', async t => {
  let stopped;
  const root = await open(t, {
    cwd: workspace(), respond: () => 'unexpected',
    extensions: [pi => pi.events.on('bitter-pi:agents:start', ({ id }) => { stopped = call(root, 'stop', { id }); })],
  });
  const { id, state } = await start(root);
  assert.equal(state, 'running');
  assert.deepEqual(await stopped, { id });
  assert.equal((await wait(root, id))[0].state, 'stopped');
  assert.deepEqual(root.requests, []);
});

test('a stop during slow startup meters committed work and disposes once after acquisition',
  { timeout: 20000 }, async t => {
    const entered = Promise.withResolvers(), release = Promise.withResolvers();
    const trace = [];
    const root = await open(t, {
      cwd: workspace(), settings: { reportUsage: true }, respond: () => 'unexpected',
      childExtensions: [pi => {
        const charge = input => pi.appendUsage({ kind: 'extension', provider: 'reader', model: 'index',
          usage: { input, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: input,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } });
        pi.on('session_start', async () => {
          charge(7);
          entered.resolve();
          await release.promise;
          trace.push('acquired');
          charge(3);
        });
        pi.on('session_shutdown', () => { trace.push('released'); charge(9); });
      }],
    });
    const charges = () => root.session.sessionManager.getBranch().filter(e => e.type === 'usage').map(e => e.usage.totalTokens);
    const { id } = await start(root);
    try {
      await entered.promise;
      await call(root, 'stop', { id });
      // Let the real five-second cancellation bound expire before releasing startup.
      const [stopped] = (await call(root, 'wait', { completionOf: id, timeout_ms: 12000 })).results;
      assert.equal(stopped.state, 'stopped');
      assert.equal(stopped.settling, true);
      assert.equal(stopped.ownUsage.totalTokens, 7);
      assert.deepEqual(charges(), [7]);
      assert.deepEqual(trace, []);
    } finally { release.resolve(); }
    await t.waitFor(() => assert.equal(records(root).at(-1).ownUsage.totalTokens, 19));
    await root.close();
    assert.deepEqual(charges(), [7, 12]);
    assert.deepEqual(trace, ['acquired', 'released']);
    assert.deepEqual(root.requests, []);
  });
