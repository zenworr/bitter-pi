import assert from 'node:assert/strict';
import test from 'node:test';
import { initTheme, ToolExecutionComponent } from '@earendil-works/pi-coding-agent';
import { stripTerminalSequences, visibleWidth } from '@earendil-works/pi-tui';
import { transcriptCard } from '../../src/shared/activity.ts';
import { registerHistory } from '../../src/shared/history-tool.ts';
import archive from '../../extensions/archive.ts';
import session from '../../extensions/session.ts';

// Run through Pi's real call/result slots. In particular these lose structuredContent.
const tools = new Map();
const pi = { events: { on() {}, emit() {} }, on() {}, registerCommand() {}, registerTool: t => tools.set(t.name, t) };
for (const activate of [archive, session]) activate(pi);
registerHistory(pi, {}, { current() {}, agent() {} });
tools.set('processes', { name: 'processes', ...transcriptCard('Processes') });
initTheme('dark');
function view(name, args = {}) {
  const tool = tools.get(name);
  assert.ok(tool);
  const card = new ToolExecutionComponent(name, 'test', args, {}, tool, { requestRender() {} }, '/');
  card.setArgsComplete();
  const render = (width = 80) => {
    const lines = card.render(width);
    for (const row of lines) {
      assert(visibleWidth(row) <= width, `${width}: ${row}`);
      assert.doesNotMatch(row, /\x1b\]|\x07|\u202e/);
    }
    return lines.map(stripTerminalSequences).map(s => s.trimEnd()).filter(Boolean);
  };
  return { card, render, finish(text, isError = false) {
    card.updateResult({ content: [{ type: 'text', text }], details: {}, isError });
    return render();
  } };
}
const totals = costUsd => ({ input: 12344, output: 3492, cacheRead: 283600, cacheWrite: 100, costUsd });
const data = {
  model: { id: 'test-模型', provider: 'offline', thinking: 'high' },
  time: { sessionDurationSeconds: 127, sinceUserInputSeconds: 12, timezone: 'UTC', utc: '2026-04-04T00:00:00Z' },
  usage: { lastInference: totals(0.003), sinceInput: { direct: totals(0.01) }, session: { direct: totals(3), subagents: totals(2) } },
  context: { used: 152000, window: 200000, remaining: 48000, threshold: 180000, reserve: 20000, keepRecentTokens: 12345, autoCompaction: true },
  compactions: { count: 1, last: { timestamp: '2026-01-01', tokensBefore: 185000 } },
};

test('session shows only recorded costs and a bounded snapshot; expanded rows separate direct and delegated usage', () => {
  const { card, render, finish } = view('session');
  assert.match(render()[0], /… Session/);
  const lines = finish(JSON.stringify(data));
  assert.equal(lines.length, 3);
  assert.doesNotMatch(lines.join(' '), /target|12,345/);
  assert.match(lines[0], /test-模型 · high · 2m 7s/);
  assert.match(lines[1], /76% · 152k . 200k · 1 compaction$/);
  assert.match(lines[2], /Est\. USD +\$0.01 since input · \$5.00 session incl\. agents$/);
  assert.match(render(40).at(-1), /\$5.00 session/);
  card.setExpanded(true);
  for (const w of [0, 1, 2]) render(w);
  for (const w of [120, 40, 80]) {
    const body = render(w).join('\n');
    assert.match(body.replace(/\s+/g, ' '), /Recent msgs target: 12,345 tokens in addition to the summary/);
    for (const word of ['Last reply', 'Since input', '↳ Direct', '↳ Agents', '12s ago', '180,000', '185,000',
      '283,600', '567,200', '<$0.01', '$2.00', '$3.00', '$5.00', 'Last input', 'Auto-compact', 'Compactions'])
      assert(body.includes(word), word);
  }
  card.setExpanded(false);
  assert.deepEqual(render(), lines);
  const unknown = finish(JSON.stringify({ ...data, context: { ...data.context, used: null },
    usage: { sinceInput: null, session: { direct: totals(null), subagents: totals(0.1) } } }));
  assert.doesNotMatch(unknown.join(' '), /0%|\$|NaN|undefined/);
  assert.match(unknown[1], /Context +unknown \/ 200k · 1 compaction$/);
});

test('narrow expanded sessions keep wrapped values and usage details under their columns', () => {
  const { card, render, finish } = view('session');
  finish(JSON.stringify(data));
  card.setExpanded(true);
  const rows = render(44);
  const context = rows.findIndex(row => row.startsWith('  Context'));
  assert.deepEqual(rows.slice(context, context + 2),
    ['  Context      152,000 / 200,000 · 76% ·', '               48,000 remaining']);
  for (const [name, indent] of [['Last reply', 4], ['↳ Direct', 6]]) {
    const at = rows.findIndex(row => row.includes(name));
    for (const row of rows.slice(at + 1, at + 3)) assert.equal(row.search(/\S/), indent, row);
  }
});

test('session distinguishes recorded zero from unknown estimates in both scopes and layouts', () => {
  const { card, render, finish } = view('session');
  const usage = { lastInference: totals(0), sinceInput: { direct: totals(0), subagents: totals(0) },
    session: { direct: totals(2), subagents: totals(null) } };
  const lines = finish(JSON.stringify({ ...data, usage }));
  assert.match(lines.at(-1), /\$0.00 since input · — session incl\. agents/);
  card.setExpanded(true);
  for (const width of [80, 40]) {
    const rows = render(width);
    const prices = rows.filter(s => /Last reply|Since input|↳ |^  Session/.test(s)).map(s => s.split(' ').at(-1));
    assert.deepEqual(prices, ['$0.00', '$0.00', '$0.00', '$0.00', '—', '$2.00', '—']);
    assert.match(rows.at(-1), /Pi estimates in USD · — means unknown/);
  }
});

test('session durations keep whole units on narrow cards and stop at minutes after a day', () => {
  const { render, finish } = view('session');
  for (const [seconds, age] of [[0, '0s'], [59, '59s'], [60, '1m 0s'], [4729, '1h 18m 49s'],
    [86399, '23h 59m 59s'], [86400, '1d 0h 0m'], [123 * 86400 + 5939, '123d 1h 38m']]) {
    finish(JSON.stringify({ ...data, time: { ...data.time, sessionDurationSeconds: seconds } }));
    for (const width of [24, 35, 80]) assert.ok(render(width)[0].endsWith(age), age);
  }
});

test('transcript cards show a count and scope, never an opaque path or ID until expanded', () => {
  for (const [name, title, args] of [['history', 'History', { id: 'worker-4' }],
    ['history', 'History'], ['archive', 'Archive', { session: 'host:pi:secret' }]]) {
    const { card, render, finish } = view(name, args);
    const rows = finish(JSON.stringify({ path: '/private/a  b/猫.jsonl', count: 32401 }));
    assert.equal(rows.length, 1);
    assert(rows[0].includes(title));
    assert.match(rows[0], /32,401 rows/);
    assert.doesNotMatch(rows[0], /private|secret/);
    assert.doesNotMatch(rows[0], /worker-4/);
    card.setExpanded(true);
    assert.match(render().join(' '), /private\/a  b/);
    assert.match(render(24).join(' '), /Temporary export · expires when this run ends/);
    if (name === 'archive') assert.match(render().join(' '), /host:pi:secret/);
  }
});

test('compact shows the request without revealing legacy instructions or validation arguments', () => {
  const { card, render, finish } = view('compact', { instructions: 'Remember K505' });
  assert.deepEqual(finish('Compaction requested at the end of this run.'), ['↗ Compaction requested']);
  card.setExpanded(true);
  assert.deepEqual(render(), ['↗ Compaction requested']);
  card.setExpanded(false);
  const invalid = 'Validation failed for tool "compact":\nReceived arguments:\n{"instructions":"SECRET"}';
  assert.doesNotMatch(finish(invalid, true).join(' '), /SECRET/);
  card.setExpanded(true);
  assert.doesNotMatch(render().join(' '), /SECRET/);
  card.setExpanded(false);
  assert.match(finish('Waiting for input', true)[0], /✗ Compaction · Waiting for input/);
  for (const name of ['session', 'history', 'compact']) {
    const v = view(name);
    const bad = 'failure \x1b]52;c;private\x07\u202e';
    assert.match(v.finish(bad, true)[0], /✗ .*failure/);
    assert.match(v.finish(bad)[0], /\? .*failure/);
  }
});

test('rendered snapshots fit narrow terminals across theme changes, cached frames, partial updates and replay', () => {
  for (const name of ['session', 'archive', 'compact']) {
    const v = view(name, { session: 'a界'.repeat(100), instructions: '界'.repeat(120) });
    v.card.markExecutionStarted();
    v.card.updateResult({ content: [], details: {} }, true);
    assert.equal(v.render().length, 1);
    v.finish(JSON.stringify(name === 'session' ? data : { count: 1, path: '猫'.repeat(50) }));
    for (const expanded of [true, false]) {
      v.card.setExpanded(expanded);
      for (const scheme of ['light', 'dark']) {
        initTheme(scheme); v.card.invalidate();
        for (const w of [8, 24, 40, 80, 120]) assert.deepEqual(v.render(w), v.render(w));
      }
    }
  }
});

test('expanded Processes preserves exported capacity, including zero, without inventing legacy values', () => {
  for (const slots of [{ freeSlots: 0, slotLimit: 2 }, {}, { freeSlots: 1 }, { freeSlots: -1, slotLimit: 2 }]) {
    const { card, finish, render } = view('processes');
    const closed = finish(JSON.stringify({ path: '/private/rows.jsonl', count: 3, ...slots }));
    assert.equal(closed.length, 1);
    assert.match(closed[0], /Processes · 3 rows/);
    assert.doesNotMatch(closed[0], /private|slots|export/);
    card.setExpanded(true);
    for (const width of [24, 120]) {
      const body = render(width).join(' ');
      assert.match(body, /Temporary export · expires when this run ends \/private\/rows.jsonl/);
      if (slots.freeSlots === 0) assert.match(body, /At export: 0 of 2 worker slots free/);
      else assert.doesNotMatch(body, /slots/);
    }
  }
});
