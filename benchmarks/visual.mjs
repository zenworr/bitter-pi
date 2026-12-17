// Offline layout and replay cost with real Pi components, not terminal I/O.
// node --experimental-transform-types --expose-gc benchmarks/visual.mjs
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';

const home = mkdtempSync(join(tmpdir(), 'bitter-visual-'));
process.on('exit', () => rmSync(home, { recursive: true, force: true }));
Object.assign(process.env, { HOME: home, PI_CODING_AGENT_DIR: home, PI_OFFLINE: '1' });
process.chdir(home);
const { ToolExecutionComponent, ExtensionSelectorComponent, initTheme, createEventBus } = await import('@earendil-works/pi-coding-agent');
const { getKeybindings, visibleWidth, Text } = await import('@earendil-works/pi-tui');
initTheme('dark');
const tools = new Map(), noop = () => {};
const pi = { on: noop, registerCommand: noop, registerMessageRenderer: noop, events: createEventBus(),
  registerTool: t => tools.set(t.name, t) };
for (const name of ['jobs', 'agents', 'history', 'session', 'archive']) (await import(`../extensions/${name}.ts`)).default(pi);
const { menu } = await import('../src/agents/menu.ts');
const { inspect } = await import('../src/jobs/inspect.cjs');
const tui = { terminal: { rows: 24, columns: 80 }, requestRender: noop };
const keys = getKeybindings();
let theme;
new ToolExecutionComponent('theme', '0', {}, {}, { renderCall(_, t) { theme = t; return new Text(''); } }, tui, home);
assert(theme);
const usage = { input: 12981, output: 1430, cacheRead: 120000, cacheWrite: 10, costUsd: 0.138 };
const snapshot = { model: { provider: 'offline', id: 'example-1', thinking: 'high' },
  time: { sessionDurationSeconds: 7000, sinceUserInputSeconds: 60, local: '2026-03-10T12:23:00Z' },
  context: { used: 114789, window: 200000, threshold: 180000, remaining: 85211, autoCompaction: true },
  compactions: { count: 15, last: null }, usage: { lastInference: usage, sinceInput: {direct:usage}, session: {direct:usage} } };
const id = 'job_00000000-0000-4000-8000-000000000000';
const done = { id, kind: 'job', label: 'Run checks', state: 'finished', durationMs: 4560, reason: 'exit', exitCode: 0 };
const cases = [
  ['agent', { prompt: 'Check the release notes.', name: 'worker-1', subagent_type: 'worker' },
    'Agent ID: abc123 (worker-1) · background · running', { status: 'running', name: 'worker-1' }],
  ['agent_result', { agent_id: 'worker-1' }, 'Agent: abc123 (Check release notes)\nType: worker | Status: completed\nVerified.', { status: 'completed', name: 'worker-1', preview: 9, tokens: 41200 }],
  ['job_read', { id }, { ...done, output: 'ok\n'.repeat(100), cursor: 300 }],
  ['job_run', { label: 'Run checks', timeoutSeconds: 600, command: 'npm test' }, { id }],
  ['session', {}, snapshot], ['history', {}, { path: '/tmp/pi/history/session.jsonl', count: 19248 }],
];
function card([name, args, data, details], i) {
  const spec = tools.get(name);
  assert(spec, name);
  const item = new ToolExecutionComponent(name, String(i), args, {}, spec, tui, home);
  item.setArgsComplete();
  item.updateResult({ content: [{ type: 'text', text: typeof data === 'string' ? data : JSON.stringify(data) }],
    isError: false, details: spec.renderCall && details ? { ...details } : {}, durationMs: 213 });
  return item;
}
const log = (label, data) => console.log(JSON.stringify({ label, ...data }));
const round = n => Number(n.toFixed(3));
function time(label, fn, rounds = 13) {
  const times = [];
  for (let i = 0; i <= rounds; i++) {
    const t = performance.now();
    fn(i);
    if (i) times.push(performance.now() - t);
  }
  times.sort((a, b) => a - b);
  log(label, { medianMs: round(times[rounds >> 1]), p95Ms: round(times[Math.floor(rounds * 0.95)]) });
}
function heap() { global.gc?.(); return process.memoryUsage().heapUsed; }
function replay() {
  const rows = Array.from({ length: 2400 }, (_, i) => cases[i % cases.length]);
  const create = () => rows.map(card);
  const draw = (cards, width) => cards.reduce((n, c) => n + c.render(width).length, 0);
  const before = heap();
  const cards = create();
  const lines = draw(cards, 80);
  log('replay', { cards: cards.length, lines, heapMiB: round((heap() - before) / 2 ** 20) });
  time('cached-frame', () => draw(cards, 80), 61);
  time('resize', i => draw(cards, i % 2 ? 80 : 40));
  time('expand-collapse', () => {
    for (const expanded of [true, false]) {
      for (const c of cards) c.setExpanded(expanded);
      draw(cards, 80);
    }
  }, 5);
  time('restore-and-render', () => draw(create(), 80), 5);
  const large = card(['job_read', { id }, { ...done, cursor: 32000, output: 'foo\n'.repeat(8000) }], 1);
  large.setExpanded(true);
  log('expanded-read', { lines: large.render(80).length });
}
replay();
const agents = Array.from({ length: 500 }, (_, i) => ({ id: `agent-${i}`, handle: `worker-${i}`, type: 'worker',
  description: `Review test fixtures for compacted sessions ${i}`, status: i < 2 ? 'running' : 'completed',
  startedAt: Date.now() - 124000, completedAt: i < 2 ? undefined : Date.now() - 19000, model: { id: 'gpt-6.3-astra' },
  thinking: 'high', turns: 9, runTokens: 41983, contextPercent: 64, runTools: 8, lastTool: 'bash', ownUsage: { totalTokens: 132047, cost: { total: 1.32456 } } }));
const app = { settings: { widgetMode: 'all', showModel: true, showCost: true },
  list: () => agents.slice(), profiles: () => [],
  launch(_ctx, _jobOrProfile, _message) { assert.fail('Unexpected agent launch'); } };
const jobs = Array.from({ length: 500 }, (_, i) => ({ ...done, id: `job_${i}`, startedAt: Date.now() - 10000,
  state: i < 2 ? 'running' : 'finished', endedAt: i < 2 ? undefined : Date.now(), bytes: 53691, label: `Check test fixtures · ${i}` }));
const items = new Map(jobs.map(x => [x.id, x]));
let reads = 0;
const { appendTail, readOutput } = (await import('../src/jobs/output.cjs')).default;
const chunk = Buffer.from('Build output · passed\n'.repeat(1400));
for (const j of jobs.slice(0, 2)) {
  j.tail = Buffer.alloc(0); j.bytes = 0;
  appendTail(j, chunk);
}
// Match the old controller's list projection and the inspector's direct local snapshot.
const controller = { inspectAll: () => ({ items: jobs.slice() }), inspectItem: id => items.get(id),
  list: () => ({ items: jobs.slice().filter(() => true).map(({ id, kind, state, startedAt, endedAt, label }) =>
    ({ id, kind, state, startedAt, ...(endedAt !== undefined ? { endedAt } : {}), label })) }),
  read({ id }) { reads++; return { ...readOutput(items.get(id)), state: 'running' }; } };
const events = createEventBus();
let view;
const ctx = { cwd: home, isProjectTrusted: () => false, mode: 'tui', sessionManager: {getSessionId: () => 'synthetic'}, ui: {
  theme, select(title, options) { view = new ExtensionSelectorComponent(title, options, noop, noop); },
  custom(fn) { view = fn(tui, theme, keys, noop); },
} };
for (const [label, open] of [['agents', () => menu(ctx, app)], ['jobs', () => inspect(ctx, controller, events)]]) {
  for (let i = 0; i < 12; i++) {
    await open(); view.render(80); view.dispose?.(); view = undefined;
  }
  const before = heap();
  const times = [];
  for (let i = 0; i < 32; i++) {
    view = undefined;
    const start = performance.now();
    await open();
    assert(view, label);
    const height = view.render(80).length;
    if (i) times.push(performance.now() - start);
    if (!i) log(label + '-height', { height, narrow: view.render(40).length });
    if (i < 31) view.dispose?.();
  }
  log(label + '-open', { medianMs: round(times.sort((a, b) => a - b)[15]) });
  time(label + '-navigation', i => {
    view.handleInput(i % 2 ? '\x1b[A' : '\x1b[B');
    view.render(80);
  }, 101);
  time(label + '-resize', i => view.render(i % 2 ? 80 : 40), 51);
  for (const w of [40, 80, 120]) assert(view.render(w).every(line => visibleWidth(line) <= w));
  view.dispose?.(); view = undefined;
  log(label + '-closed', { heapDeltaKiB: round((heap() - before) / 1024) });
}

// A real activity panel with 100 agents, 50 jobs and 50 watches, using the
// suite's single clock. Advance virtual time without measuring terminal I/O.
const { roster } = await import('../src/jobs/roster.cjs');
const { ui } = await import('../src/agents/ui.ts');
const layout = await import('../src/shared/activity.ts');
const handlers = {};
let panel;
const screen = { theme, setStatus: noop, addAutocompleteProvider: noop,
  setWidget(_, build) { panel = build?.(tui, theme); } };
const live = agents.slice(0, 100).map(row => ({ ...row, background: true, status: 'running' }));
const fleet = ui({ ...pi, on: (k, fn) => { handlers[k] = fn; } }, { ...app, list: () => live });
await handlers.session_start({}, { mode: 'tui', hasUI: true, ui: screen });
fleet.refresh();
const active = jobs.slice(0, 100).map((j, i) => ({ ...j, kind: i % 2 ? 'watch' : 'job', state: i % 2 ? 'waiting' : 'running',
  interval: i % 2 ? 30 : undefined, deadlineAt: Date.now() + 600000 }));
const bg = roster(pi, screen, new Map(active.map(x => [x.id, x])), layout);
bg.update(active);
const now = Date.now;
let at = now();
try {
  Date.now = () => at;
  assert(panel.render(80).length <= 4);
  time('panel-unchanged', () => panel.render(80), 201);
  time('panel-tick', () => { at += 1000; panel.render(80); }, 101);
  time('panel-refresh', () => { fleet.refresh(); bg.update(active); panel.render(80); }, 101);
} finally {
  Date.now = now;
  bg.update([]); bg.release(); fleet.dispose();
}
assert(!panel);

// Drive the previous inspector's 250 ms callback synchronously and the new
// inspector's existing-frame path at the same sample rate.
const interval = globalThis.setInterval;
let poll;
try {
  globalThis.setInterval = fn => { poll = fn; return { unref() { return this; } }; };
  await inspect(ctx, controller, events);
  view.render(80); view.handleInput('\r'); view.render(80);
  let clock = now();
  Date.now = () => clock;
  const sample = () => { clock += 250; poll?.(); view.render(80); };
  const start = reads;
  for (let i = 0; i < 100; i++) sample();
  log('unchanged-follow', { reads: reads - start });
  if (!poll) assert.equal(reads, start);
  time('changed-follow', () => { appendTail(jobs[0], chunk); appendTail(jobs[1], chunk); sample(); }, 51);
  assert(reads >= start + 52);
  const prior = reads;
  // 100 busy frames over one second while a command writes continuously.
  for (let i = 1; i <= 100; i++) {
    appendTail(jobs[0], chunk); appendTail(jobs[1], chunk); clock += 10;
    if (i % 25 === 0) poll?.();
    view.render(80);
  }
  assert.equal(reads - prior, 4);
  log('busy-follow', { reads: reads - prior });
} finally {
  Date.now = now;
  view?.dispose?.(); globalThis.setInterval = interval;
}
