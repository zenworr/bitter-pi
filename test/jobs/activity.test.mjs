import { createRequire } from 'node:module';
import { inChild } from '../../src/shared/children.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, statSync } from 'node:fs';
import { cleanupSessionResources } from '@earendil-works/pi-ai';
import { setup } from './harness.mjs';
import { listing } from '../shared/listing.mjs';
import { CHANGED, REQUEST } from '../../src/jobs/status.cjs';

for (const onMount of [true, false]) test('widget failure cannot destroy jobs or prevent cleanup: mount=' + onMount, async t => {
  let called = false;
  const f = await setup(t, { mode: 'tui', hasUI: true, ui: { setWidget(_, factory) {
    if (!!factory === onMount) { called = true; throw Error('UI disposed'); }
  } } });
  const id = await f.start('exec sleep 60');
  await f.cancel(id);
  assert.equal((await f.end(id)).state, 'finished');
  await f.emit('session_shutdown');
  assert.equal(called, true);
});

test('SDK disposal releases a live job and its private snapshot', async t => {
  const f = await setup(t);
  const id = await f.start('exec sleep 60');
  const { path } = await f.call('processes', {});
  const { outputFile } = await f.read(id);
  cleanupSessionResources(f.manager.getSessionId());
  await t.waitFor(() => assert.ok(!existsSync(path) && !existsSync(outputFile)));
});

test('maintenance status counts active and pending work only; exports do not consume notices', async t => {
  const f = await setup(t);
  const snapshots = [];
  f.events.on(CHANGED, s => snapshots.push(s));
  f.events.emit(REQUEST, { sessionId: 'other', respond: assert.fail });
  assert.equal(f.snapshot().busy, false);
  const a = await f.start('exec sleep 60');
  const b = await f.start('printf private', { label: 'sensitive', notify: true });
  await t.waitFor(async () => assert.equal((await f.rows()).find(r => r.id === b)?.notice, 'pending'));
  assert.equal(f.snapshot().visibleCount, 2);
  assert.equal(f.snapshot().running, true);
  await f.cancel(a);
  await f.end(a);
  assert.deepEqual(f.snapshot(), { sessionId: f.manager.getSessionId(), busy: true, running: false, visibleCount: 1 });
  assert.deepEqual(snapshots.at(-1), f.snapshot());
  await f.cancel(b);
  assert.equal(f.snapshot().busy, false);
  assert.equal(f.snapshot().running, false);
  assert.deepEqual(snapshots.at(-1), f.snapshot());
  for (const s of snapshots) assert.deepEqual(Object.keys(s).sort(), ['busy', 'running', 'sessionId', 'visibleCount']);
});

test('ordinary inbox occupancy publishes the current status without a Jobs transition', async t => {
  const f = await setup(t);
  const changes = [];
  f.events.on(CHANGED, s => changes.push(s));
  const box = f.hub.root.box;
  box.post({ id: 'hidden', away: true }, { input: 'parked' });
  await Promise.resolve();
  assert.equal(changes.length, 0);
  for (const input of ['one', 'two']) box.post({ id: 'peer' }, { input });
  await Promise.resolve();
  assert.deepEqual(changes, [f.snapshot()]);
  assert.equal(changes[0].busy, true);
  for (const input of ['one', 'two']) assert.equal((await f.call('wait', { timeout_ms: 0 })).message.input, input);
  assert.equal(changes.length, 2);
  assert.deepEqual(changes[1], f.snapshot());
  assert.equal(changes[1].busy, false);
});

test('discarding a pending notice during shutdown never announces idle', async t => {
  const f = await setup(t);
  await f.start('true', { notify: true });
  const sessionId = f.manager.getSessionId();
  await t.waitFor(() => assert.deepEqual(f.snapshot(), { sessionId, busy: true, running: false, visibleCount: 1 }));

  // The shared inbox wakes its readers before the Jobs shutdown handler runs.
  let status;
  f.hub.root.box.listen(undefined, () => { status = f.snapshot(); });
  const changes = [];
  f.events.on(CHANGED, s => changes.push(s));
  await f.emit('session_shutdown');
  assert.deepEqual({ status, changes }, { status: { sessionId, busy: true, running: false, visibleCount: 0 }, changes: [] });
});

test('private snapshots expire together at settlement without affecting logs, branch or the next run', async t => {
  const f = await setup(t);
  const id = await f.start('printf private', { label: 'build' });
  const { outputFile } = await f.end(id);
  const list = await f.call('processes', {});
  const second = await f.call('processes', {});
  assert.equal(listing(list).find(r => r.id === id).output, undefined);
  assert.equal(statSync(list.path).mode & 0o777, 0o400);
  assert.equal(statSync(list.path.slice(0,list.path.lastIndexOf('/'))).mode & 0o777, 0o700);
  await f.emit('agent_end');
  assert.ok(existsSync(list.path) && existsSync(second.path));
  await f.emit('agent_settled');
  assert.equal(existsSync(list.path) || existsSync(second.path), false);
  assert.ok(existsSync(outputFile));
  assert.equal((await f.rows()).length, 2);
  await assert.rejects(f.call('processes', {}, f.cwd, AbortSignal.abort()), /abort/i);
});

test('child loads leave the root graph alone, without preventing a later root or reload', async () => {
  const load = createRequire(import.meta.url);
  const graph = () => load('../../src/jobs/index.cjs');
  const first = graph();
  const { default: child } = await inChild(() => import('../../extensions/jobs.ts?child'));
  inChild(() => child({}));
  assert.equal(graph(), first);
  const tools = [];
  const pi = { on() {}, events: { on() {} }, registerCommand() {}, registerTool(t) { tools.push(t); } };
  child(pi);
  assert.equal(tools[0].name, 'job_run');
  const second = graph();
  assert.notEqual(second, first);
  await import('../../extensions/jobs.ts?reload');
  assert.notEqual(graph(), second);
});
