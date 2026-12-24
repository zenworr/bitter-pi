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

test('one process countdown, cached updates and frozen elapsed time while delivery is pending', t => {
  t.mock.timers.enable({ apis: ['Date'], now: 10000 });
  const { pi, screen, draw, state } = fixture();
  const job = { id: 'opaque-job', state: 'running', label: '\x1b[31m測試\x1b[0m\u202e\n👩‍💻',
    startedAt: 5000, deadlineAt: 100000, wake: 'enabled', file: '/tmp/PRIVATE', bytes: 42 };
  const jobs = roster(pi, screen, layout);
  t.after(() => { jobs.update([]); jobs.release(); });
  const update = () => jobs.update([job]);
  update();
  assert.equal(draw(80).length, 1);
  assert.match(draw(80)[0], /^▶ 測試 👩‍💻 +will notify +1m 30s left +5s$/);
  assert.match(draw(32)[0], /1m 30s left +5s$/);
  for (let w = 0; w <= 100; w++) {
    const [line] = draw(w);
    assert.ok(visibleWidth(line) <= w);
    assert.doesNotMatch(line, /PRIVATE|opaque|\u202e|\n/);
  }
  t.mock.timers.tick(5000);
  assert.match(draw(80)[0], /1m 25s left +10s$/);
  job.bytes++;
  update();
  assert.equal(state.renders, 0);
  job.wake = 'off';
  update();
  assert.equal(state.renders, 1);
  assert.match(draw(80)[0], /1m 25s left +10s$/);
  assert.doesNotMatch(draw(80)[0], /will notify/);
  Object.assign(job, { state: 'finished', endedAt: 15000, wake: 'pending', reason: 'timeout' });
  update();
  assert.match(draw(80)[0], /^◷ .*notice pending +10s$/);
  const frozen = state.widget.render(80);
  t.mock.timers.tick(60000);
  assert.equal(state.widget.render(80), frozen);
  assert.doesNotMatch(draw(80)[0], /left/);
  jobs.update([]);
  assert.equal(state.widget, undefined);
});

for (const jobsFirst of [true, false]) test('one responsive roster, Jobs first: ' + jobsFirst, t => {
  const { pi, screen, state, terminal, draw } = fixture();
  const now = Date.now();
  const job = { id: 'opaque-job', state: 'running', label: 'Lint', startedAt: now, wake: 'enabled' };
  const ci = { id: 'ci', label: 'CI\ncheck', state: 'finished', startedAt: now - 5000, endedAt: now, wake: 'pending' };
  const agents = jobsFirst ? undefined : activity(pi, screen);
  const jobs = roster(pi, screen, layout);
  const panel = agents ?? activity(pi, screen);
  t.after(() => { jobs.update([]); panel.update('agents', []); jobs.release(); panel.release(); });
  const update = () => jobs.update([job, ci]);
  update();
  assert.equal(draw(80).length, 2);
  assert.match(draw(80)[0], /^▶ Lint +will notify +\d+s$/);
  assert.match(draw(80)[1], /^◉ CI check +notice pending +5s$/);
  const cached = state.widget.render(80);
  update();
  assert.equal(state.renders, 0);
  assert.equal(state.widget.render(80), cached);
  panel.update('agents', [{ name: 'agent', count: 6, timed: true, render: (w, n) => Array(n).fill('A'.slice(0, w)) }]);
  assert.equal(state.mounts, 1);
  assert.equal(draw(40).length, 4);
  assert.match(draw(40).join('|'), /^A\|A\|▶ Lint.*\|  \+4 agents · \+1 job$/);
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
  delete job.label;
  job.wake = 'off';
  update();
  assert.match(draw(80)[0], /^▶ Background job +\d+s$/);
  assert.doesNotMatch(draw(80)[0], /retry|will notify/);
  assert.match(draw(80)[1], /^◉ CI check +notice pending/);
  jobs.update([]);
  assert.equal(state.widget, undefined);
});

test('only displayed rows are formatted; overflow counts include pending jobs', t => {
  const { pi, screen, state, draw } = fixture();
  const jobs = roster(pi, screen, layout);
  t.after(() => { jobs.update([]); jobs.release(); });
  const rows = Array.from({ length: 250 }, (_, i) => ({
    id: 'job_fa19bc98-0000-4000-8000-000000000000', state: 'finished', startedAt: 1000, endedAt: 5500, wake: 'pending',
    get label() { assert(i < layout.maxRows); return ''; },
    get tail() { throw Error('output must not be accessed'); },
  }));
  jobs.update(rows);
  assert.equal(draw(80).length, 4);
  assert.match(draw(80)[0], /^◉ Job #fa19bc +notice pending +4s$/);
  assert.equal(draw(80).at(-1), '  +247 jobs');
  rows.pop();
  jobs.update(rows);
  assert.equal(state.renders, 1);
  assert.equal(draw(80).at(-1), '  +246 jobs');
});

test('controller sets count overflow without visiting hidden jobs or pending notices', t => {
  const { pi, screen, draw } = fixture();
  const jobs = roster(pi, screen, layout);
  t.after(() => { jobs.update([]); jobs.release(); });
  const hidden = { get state() { throw Error('hidden job visited'); } };
  const active = new Set(Array.from({ length: layout.maxRows }, (_, i) =>
    ({ label: `Live ${i}`, state: 'running', startedAt: Date.now() })));
  active.add(hidden);
  const pending = new Set(Array.from({ length: 1000 }, (_, i) =>
    ({ label: `Ready ${i}`, state: 'finished', wake: 'pending', startedAt: 0, endedAt: 1000 })));
  jobs.update(active, pending);
  assert.match(draw(80)[0], /Live 0/);
  assert.equal(draw(80).at(-1), `  +${active.size + pending.size - 3} jobs`);
  jobs.update(new Set(), pending);
  assert.match(draw(80)[0], /Ready 0 .*notice pending/);
  assert.equal(draw(80).at(-1), '  +997 jobs');
});
