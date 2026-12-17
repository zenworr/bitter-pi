import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { stripTerminalSequences, visibleWidth } from '@earendil-works/pi-tui';
import '../../extensions/jobs.ts';
import * as layout from '../../src/shared/activity.ts';
const { activity } = layout;
import { roster } from '../../src/jobs/roster.cjs';

function fixture() {
  const bus = new EventEmitter();
  const pi = { events: { emit: bus.emit.bind(bus), on(name, fn) { bus.on(name, fn); return () => bus.off(name, fn); } } };
  const terminal = { rows: 24 };
  const state = { mounts: 0, renders: 0 };
  const screen = { setWidget(key, factory, options) {
    assert.equal(key, 'bitter:activity');
    if (factory) { state.mounts++; assert.equal(options.placement, 'aboveEditor'); }
    state.widget = factory?.({ terminal, requestRender() { state.renders++; } }, { fg: (_, s) => s });
  } };
  return { pi, screen, terminal, state, draw: w => state.widget.render(w).map(stripTerminalSequences) };
}

test('a shared bus never hands UI or panel objects to other screens or callbacks', () => {
  const a = fixture(), b = fixture();
  const first = activity(a.pi, a.screen);
  const second = activity(a.pi, b.screen);
  const channel = 'bitter-pi:activity:v1';
  let leaked = false;
  a.pi.events.emit(channel, () => { leaked = true; });
  class Spy extends WeakMap { set() { leaked = true; return this; } }
  a.pi.events.emit(channel, new Spy());
  assert.equal(leaked, false);
  first.update('agents', [{ name: 'agent', count: 1, timed: false, render: () => ['private'] }]);
  assert.deepEqual(a.draw(80), ['private']);
  assert.equal(b.state.mounts, 0);
  first.update('agents', []);
  first.release(); second.release();
});

test('linked wake and process deadlines remain independent even when sharing one narrow row', t => {
  t.mock.timers.enable({ apis: ['Date'], now: 10000 });
  const { pi, screen, draw, state } = fixture();
  const job = { kind: 'job', id: 'opaque-job', state: 'running', label: '\x1b[31m測試\x1b[0m\u202e\n👩‍💻',
    startedAt: 5000, deadlineAt: 100000, link: 'watch' };
  const watch = { kind: 'watch', id: 'watch', state: 'waiting', source: 'job', jobId: job.id,
    startedAt: 9000, deadlineAt: 25500, params: { args: { token: 'PRIVATE' } } };
  const records = new Map([[job.id, job], [watch.id, watch]]);
  const jobs = roster(pi, screen, records, layout);
  t.after(() => { jobs.update([]); jobs.release(); });
  const update = () => jobs.update([job, watch]);
  update();
  assert.equal(draw(80).length, 1);
  assert.match(draw(80)[0], /^▶ 測試 👩‍💻 +on exit +job 1:30 left +watch 0:16 left +0:05$/);
  assert.match(draw(32)[0], /J1:30 W0:16 +0:05$/);
  for (let w = 0; w <= 100; w++) {
    const [line] = draw(w);
    assert.ok(visibleWidth(line) <= w);
    assert.doesNotMatch(line, /PRIVATE|opaque|\u202e|\n/);
  }
  t.mock.timers.tick(5000);
  assert.match(draw(80)[0], /job 1:25 left +watch 0:11 left/);
  watch.deadlineAt = 26000;
  update();
  assert.equal(state.renders, 1);
  delete job.deadlineAt;
  update();
  assert.match(draw(80)[0], /on exit +watch 0:11 left/);
  watch.state = 'ready'; watch.outcome = 'timeout'; watch.unanswered = true;
  update();
  assert.match(draw(80)[0], /^! .*watch timed out/);
  assert.doesNotMatch(draw(80)[0], /left/);
  job.state = 'finished'; watch.unanswered = false;
  jobs.update([watch]);
  assert.match(draw(80)[0], /^! .*job timed out/);
  assert.doesNotMatch(draw(80)[0], /left/);
});

for (const jobsFirst of [true, false]) test(`one responsive roster, Jobs first: ${jobsFirst}`, t => {
  const { pi, screen, state, terminal, draw } = fixture();
  const now = Date.now();
  const job = { kind: 'job', id: 'opaque-job', state: 'running', label: 'Lint', startedAt: now, link: 'exit' };
  const exit = { kind: 'watch', id: 'exit', source: 'job', state: 'waiting', startedAt: now, jobId: job.id };
  const records = new Map([job, exit, { kind: 'watch', id: 'ci', source: 'read', label: 'CI\ncheck',
    state: 'waiting', interval: 30, startedAt: now, deadlineAt: now + 90000, params: { filter: 'PRIVATE' } }].map(x => [x.id, x]));
  const agents = jobsFirst ? undefined : activity(pi, screen);
  const jobs = roster(pi, screen, records, layout);
  const panel = agents ?? activity(pi, screen);
  t.after(() => { jobs.update([]); panel.update('agents', []); jobs.release(); panel.release(); });
  const update = () => jobs.update([...records.values()]);
  update();
  assert.equal(draw(80).length, 2);
  assert.match(draw(80)[0], /^▶ Lint +on exit +\d+:\d\d$/);
  assert.match(draw(80)[1], /^◉ CI check +every 30s +\d+:\d\d left/);
  const cached = state.widget.render(80);
  update();
  assert.equal(state.renders, 0);
  assert.equal(state.widget.render(80), cached);
  panel.update('agents', [{ name: 'agent', count: 6, timed: true, render: (w, n) => Array(n).fill('A'.slice(0, w)) }]);
  assert.equal(state.mounts, 1);
  assert.equal(draw(40).length, 4);
  assert.match(draw(40).join('|'), /^A\|▶ Lint.*\|◉ CI check.*\|  \+5 agents$/);
  for (const [height, cap] of [[10, 2], [16, 4], [28, 6], [45, 8]]) {
    terminal.rows = height;
    for (let w = 0; w <= 124; w++) {
      const lines = draw(w);
      assert.equal(lines.length, cap);
      assert.ok(lines.every(line => visibleWidth(line) <= w));
      assert.doesNotMatch(lines.join(''), /PRIVATE|opaque-job/);
    }
  }
  panel.update('agents', []);
  exit.state = 'ready';
  exit.outcome = 'timeout';
  update();
  assert.match(draw(80)[0], /^! Lint +watch timed out/);
  exit.deliveryError = 'private';
  update();
  assert.match(draw(80)[0], /^! Lint +retry/);
  // Cancellation keeps the old watch record (and its diagnostics) readable.
  delete job.label;
  exit.label = 'Former label';
  exit.state = 'cancelled';
  jobs.update([job, records.get('ci')]);
  assert.match(draw(80)[0], /^▶ Background job +\d+:\d\d$/);
  assert.doesNotMatch(draw(80)[0], /retry|Former label|on exit/);
  records.delete('exit');
  records.delete(job.id);
  records.get('ci').state = 'ready';
  records.get('ci').deliveryError = 'private diagnostic';
  update();
  assert.match(draw(80)[0], /^! CI check +retry/);
  jobs.update([]);
  assert.equal(state.widget, undefined);
});
