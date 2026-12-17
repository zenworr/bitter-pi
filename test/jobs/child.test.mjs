import { listing as jobRows } from '../shared/listing.mjs';
import test from 'node:test';
import { existsSync } from 'node:fs';
import assert from 'node:assert/strict';
import { createEventBus } from '@earendil-works/pi-coding-agent';
import extension from '../../extensions/jobs.ts';

// Model an extension runner per invocation host. An agent can resume on the
// same runner; it must not receive results addressed to the previous run.
function host(id, events = createEventBus()) {
  const handlers = new Map(), tools = new Map();
  const ctx = { cwd: process.cwd(), sessionManager: { getSessionId: () => id }, isIdle: () => false };
  const api = {
    events, registerCommand() {}, registerTool(t) { tools.set(t.name, t); },
    on(key, fn) {
      if (!handlers.has(key)) handlers.set(key, new Set());
      const set = handlers.get(key);
      set.add(fn);
      return () => set.delete(fn);
    },
    sendMessage() { assert.fail('No idle child activations'); },
  };
  async function emit(type, e = {}) {
    let result;
    for (const fn of [...handlers.get(type) ?? []]) result = await fn({ type, ...e }, ctx) ?? result;
    return result;
  }
  async function call(name, p) {
    const result = await tools.get('job_' + name).execute('id', p, undefined, undefined, ctx);
    return result.structuredContent;
  }
  return { api, emit, call, ctx, draft: () => emit('agent_before_settle', { outcome: 'completed', entries: [] }),
    accept: entry => emit('context_with_system', { messages: [{ ...entry, role: 'custom' }] }),
    armed: () => !!handlers.get('agent_before_settle')?.size };
}

async function setup(t, bus) {
  const root = host('root', bus);
  extension(root.api);
  await root.emit('session_start');
  t.after(() => root.emit('session_shutdown'));
  function agent(id, parent) {
    const session = host(id);
    let bridge;
    const line = { parent, depth: (parent?.depth ?? 0) + 1, anchor: null };
    root.api.events.emit('bitter-pi:jobs:bind', { root: root.ctx.sessionManager, line, attach(b) { bridge = b; } });
    bridge.install(session.api);
    bridge.open(line);
    return { ...session, ...bridge, line };
  }
  return { root, agent };
}

test('only watched jobs arm a settlement preview; closing hands off running work', async t => {
  const { root, agent } = await setup(t);
  const a = agent('a');
  const job = await a.call('run', { command: 'exec sleep 30' });
  assert.equal(a.armed(), false);
  await a.call('watch', { ...job, enabled: true });
  assert.equal(a.armed(), true);
  assert.equal(root.armed(), false);
  await a.call('watch', { ...job, enabled: false });
  assert.equal(a.armed(), false);
  await a.call('watch', { ...job, enabled: true });
  a.close();
  assert.equal(a.armed(), false);
  assert.equal(root.armed(), true);
  assert.equal((await root.call('read', job)).wake, 'enabled');
  await assert.rejects(a.call('read', job), /session changed/);
});

test('an unacknowledged draft falls back to the nearest surviving agent, not a resumed invocation', async t => {
  const { root, agent } = await setup(t);
  const a = agent('a'), b = agent('b', a.line);
  const job = await b.call('run', { command: 'echo evidence', wakeOnExit: true });
  const sibling = await a.call('run', { command: 'echo sibling', wakeOnExit: true });
  for (const row of [job, sibling]) await root.call('read', { ...row, waitSeconds: 5 });
  assert.deepEqual(jobRows(await b.call('list', {})).map(v => v.id), [job.id]);
  for (const name of ['read', 'cancel', 'watch']) await assert.rejects(b.call(name, sibling), /unknown_handle/);
  await assert.rejects(b.call('list', { after: sibling.id }), /unsupported/);
  const [unconfirmed] = (await b.draft()).entries;
  assert.match(unconfirmed.content, /evidence/);
  assert.doesNotMatch(unconfirmed.content, /sibling/);
  b.close();
  b.open({ ...b.line });
  await b.accept(unconfirmed);
  assert.equal(await b.draft(), undefined);
  assert.equal(await root.draft(), undefined);
  const [accepted] = (await a.draft()).entries;
  for (const id of [job.id, sibling.id]) assert.equal(accepted.content.split(JSON.stringify(id)).length, 2);
  await a.accept(accepted);
  a.close();
  for (const row of [job, sibling]) assert.equal((await root.call('read', row)).wake, 'sent');
  assert.equal(await root.draft(), undefined);
});

test('root and child lists expire independently, including a parked and resumed child', async t => {
  const { root, agent } = await setup(t);
  const a = agent('a'), b = agent('b', a.line);
  const job = await b.call('run', { command: 'printf child' });
  await b.call('read', { ...job, waitSeconds: 5 });
  const peer = await root.call('run', { command: 'exec sleep 30' });
  const [all, parent, child] = await Promise.all([root, a, b].map(x => x.call('list', {})));
  assert.deepEqual(jobRows(all).map(x => x.id), [job.id, peer.id]);
  assert.deepEqual(jobRows(parent), jobRows(child));
  assert.deepEqual(jobRows(child).map(x => x.id), [job.id]);
  await a.emit('agent_end');
  assert.ok(!existsSync(parent.path) && existsSync(child.path) && existsSync(all.path));
  b.close();
  b.open({ ...b.line });
  const resumed = await b.call('list', {});
  assert.deepEqual(jobRows(resumed), []);
  await t.waitFor(() => assert.ok(!existsSync(child.path)));
  await root.emit('agent_end');
  assert.ok(!existsSync(all.path) && existsSync(resumed.path));
  await b.emit('session_tree');
  assert.ok(!existsSync(resumed.path));
  const childEnd = await b.call('list', {});
  const branchEnd = await a.call('list', {});
  await b.emit('session_shutdown');
  assert.ok(!existsSync(childEnd.path) && existsSync(branchEnd.path));
  await root.emit('session_tree');
  assert.ok(!existsSync(branchEnd.path));
});

test('an explicit stop closes admission and stops work through a finished creator, not its siblings', async t => {
  const { root, agent } = await setup(t);
  const a = agent('a'), b = agent('b', a.line), other = agent('c');
  const sibling = await other.call('run', { command: 'exec sleep 30' });
  const child = await b.call('run', { command: 'exec sleep 30', wakeOnExit: true });
  b.close();
  const start = a.call('run', { command: 'true' });
  root.api.events.emit('bitter-pi:jobs:cancel', a.line);
  await assert.rejects(start, /owner stopped/);
  const r = await root.call('read', { ...child, waitSeconds: 5 });
  assert.equal(r.wake, 'off');
  assert.equal(r.reason, 'cancelled');
  assert.notEqual((await root.call('read', sibling)).state, 'finished');
  assert.equal((await root.call('list', {})).count, 2);
});

test('a branch change invalidates child controls and a concurrent start', async t => {
  const { root, agent } = await setup(t);
  const a = agent('a');
  const start = a.call('run', { command: 'true' });
  await root.emit('session_tree');
  await assert.rejects(start, /session changed/);
  await assert.rejects(a.call('list', {}), /session changed/);
  assert.deepEqual(jobRows(await root.call('list', {})), []);
});

test('shared event buses keep ownership local and cancelled drafts never fall back to root', async t => {
  const bus = createEventBus();
  const first = await setup(t, bus), second = await setup(t, bus);
  const a = first.agent('child');
  const job = await a.call('run', { command: 'echo cancelled', wakeOnExit: true });
  await first.root.call('read', { ...job, waitSeconds: 5 });
  assert.deepEqual(jobRows(await second.root.call('list', {})), []);
  assert.ok(await a.draft());
  bus.emit('bitter-pi:jobs:cancel', a.line);
  a.close();
  assert.equal((await first.root.call('read', job)).wake, 'off');
  assert.equal(await first.root.draft(), undefined);
});
