import { Theme, type AgentToolResult, type ToolDefinition } from '@earendil-works/pi-coding-agent';
import { stripTerminalSequences, visibleWidth, type Component } from '@earendil-works/pi-tui';
import { expect, it, vi } from 'vitest';
import type { Agents } from '../../src/agents/agents.ts';
import { controls } from '../../src/agents/controls.ts';
import type { Job } from '../../src/agents/types.ts';

type ToolRenderContext = Parameters<NonNullable<ToolDefinition['renderCall']>>[2];
const theme = new Theme({ success: 2, error: 1, warning: 3, muted: 7, accent: 12, text: 15, toolTitle: 15, toolOutput: 14, dim: 8,
  thinkingXhigh: 13 } as ConstructorParameters<typeof Theme>[0], { selectedBg: 0 } as ConstructorParameters<typeof Theme>[1], '256color');
const plain = (c: Component, width = 100) => c.render(width).map(s => stripTerminalSequences(s).trimEnd()).join('\n');
const job = (props: Partial<Job> = {}) => ({ id: '01234567-1234-567', handle: 'audit', type: 'worker', description: 'Inspect',
  status: 'completed', startedAt: 1, result: 'Found it.', settled: true, done: Promise.resolve(), ...props } as Job);

function tools(rows: Job[] = [], nested = false) {
  const files = { subagentTool: () => ({ name: 'agent_history' }),
    write: (all: Job[]) => ({ path: '/tmp/results.jsonl', count: all.length }) };
  const app = { registry: new Map(), jobs: new Map(), settings: {}, files, records: { read: new WeakSet(), save() {} },
    find: (id: string) => rows.find(r => id === r.id || id === r.handle), discover: () => [...rows], spawn: () => rows[0],
    consume: (r: Job) => r.settled, steer: () => true, stop: () => true } as unknown as Agents;
  return controls(app, nested ? { files, profile: {} } as unknown as Job : undefined);
}
const run = (tool: ToolDefinition, args: object) => tool.execute('t', args, undefined, undefined, {} as never);

// Match Pi's two render slots. Neither live rendering nor JSON replay gets structuredContent.
function draw(tool: ToolDefinition, args: object, result: AgentToolResult<any>, expanded = false, durationMs?: number) {
  const ctx = { args, expanded, isPartial: false, state: {}, durationMs, isError: result.isError } as ToolRenderContext;
  expect(tool.renderShell).toBe('self');
  expect(tool.renderCall!(args, theme, ctx).render(80)).toEqual([]);
  const { content, details } = JSON.parse(JSON.stringify(result));
  return tool.renderResult!({ content, details }, ctx, theme, ctx);
}

it('renders actual background dispatch and foreground resume without echoing the task or changing the report', async () => {
  const j = job({ status: 'running', background: true });
  const [agent] = tools([j]);
  const args = { prompt: 'PRIVATE_TASK', description: 'Check the cache', name: 'audit', subagent_type: 'worker' };
  const ctx = { args, isPartial: true, expanded: true, executionStarted: false } as ToolRenderContext;
  const pending = agent.renderCall!(args, theme, ctx);
  expect(plain(pending)).toBe('… Agent  @audit  Check the cache');
  const bg = await run(agent, args);
  expect(bg.content).toEqual([{ type: 'text', text: `Agent ID: ${j.id} (audit) · background · running` }]);
  expect(plain(draw(agent, args, bg))).toBe('▶ Agent  @audit  background · running  Check the cache');
  expect(plain(draw(agent, args, bg, true))).not.toContain('PRIVATE_TASK');
  Object.assign(j, { status: 'completed', background: false });
  const resume = { ...args, resume: j.id };
  const fg = await run(agent, resume);
  expect(fg.content).toEqual([{ type: 'text', text: `Agent: ${j.id} (Inspect)\nType: worker | Status: completed\nFound it.` }]);
  expect(fg.structuredContent).toEqual({ id: j.id, handle: 'audit', type: 'worker', description: 'Inspect',
    status: 'completed', startedAt: 1, result: 'Found it.' });
  expect(JSON.parse(JSON.stringify(fg.details))).toEqual({ status: 'completed', name: 'audit', preview: 9 });
  expect(plain(draw(agent, resume, fg, false, 121000))).toMatch(/^✓ Resume  @audit  completed  Found it\. +2m 1s$/);
  const long = draw(agent, resume, fg, false, 4_729_000);
  expect(plain(long, 32)).toMatch(/1h 18m 49s$/);
  expect(plain(long, 24)).not.toContain('1h');
  const expanded = plain(draw(agent, resume, fg, true));
  expect(expanded).toContain(j.id);
  expect(expanded.match(/Found it/g)).toHaveLength(1);
  expect(expanded).not.toContain('PRIVATE_TASK');
});

it('never echoes Pi validation argument dumps on replay', () => {
  const [tool] = tools();
  const text = 'Validation failed for tool "agent":\n  - bad type\n\nReceived arguments:\n{"prompt":"SECRET"}';
  const failure = { content: [{ type: 'text' as const, text }], details: {}, isError: true };
  for (const expanded of [false, true]) {
    const message = plain(draw(tool, {}, failure, expanded));
    expect(message).toContain('Invalid arguments');
    expect(message).not.toContain('SECRET');
  }
});

it('distinguishes detach, successful wrap-up and hard limits without changing the model report', async () => {
  const j = job({ status: 'running', settled: false, done: new Promise(() => {}), result: undefined });
  const [agent, get] = tools([j]);
  const args = { description: 'Audit', max_minutes: 5, run_in_background: false, subagent_type: 'worker' };
  const pending = run(agent, args);
  j.detached!();
  const launched = await pending;
  expect(plain(draw(agent, args, launched))).toMatch(/detached · running.*wrap-up after 5m 0s/);
  expect(launched.structuredContent).not.toHaveProperty('detached');
  Object.assign(j, { limit: 'time', settled: true, usage: { totalTokens: 12345 } });
  const input = { agent_id: 'audit' };
  for (const [status, message] of [['steered', 'wrapped up'], ['aborted', 'limit reached']]) {
    Object.assign(j, { status });
    const line = plain(draw(get, input, await run(get, input)));
    expect(line).toContain(message + ' · time');
    expect(line).toContain('12k tok lifetime');
  }
});

it('keeps delegates and history tools free of renderer state and serialized card details', async () => {
  const nested = tools([job()], true);
  for (const tool of [...nested, tools()[4]]) expect(tool.renderCall ?? tool.renderResult).toBeUndefined();
  expect((await run(nested[1], { agent_id: 'audit' })).details).toEqual({});
});

it('times an executing wait on demand, never an argument stream, partial update, or replay', async () => {
  vi.useFakeTimers();
  const now = vi.spyOn(Date, 'now');
  try {
    const [, get] = tools([job()]);
    const args = { agent_id: ['audit', 'b'], wait: 'any', timeout_ms: 65000 };
    const ctx = { args, state: {}, isPartial: true, executionStarted: false, invalidate: vi.fn() } as unknown as ToolRenderContext;
    const partial = { content: [{ type: 'text' as const, text: 'raw update' }], details: {} };
    expect(get.renderResult!(partial, ctx, theme, ctx).render(80)).toEqual([]);
    const draft = get.renderCall!(args, theme, ctx);
    expect(plain(draft)).toMatch(/^… Wait any  2 agents +limit 1m 5s$/);
    expect(now).not.toHaveBeenCalled();
    ctx.executionStarted = true;
    const wait = get.renderCall!(args, theme, ctx);
    const first = wait.render(70);
    vi.advanceTimersByTime(900);
    expect(wait.render(70)).toBe(first);
    vi.advanceTimersByTime(1200);
    expect(plain(wait)).toMatch(/1m 3s left$/);
    expect(plain(get.renderCall!(args, theme, ctx), 24)).toMatch(/1m 3s left$/);
    expect(plain(get.renderCall!({ ...args, timeout_ms: undefined }, theme, ctx))).toMatch(/2s$/);
    vi.advanceTimersByTime(70000);
    expect(plain(wait)).toMatch(/0s left$/);
    expect(ctx.invalidate).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
    const result = await run(get, args);
    now.mockClear();
    const final = draw(get, args, result, false, 2284);
    expect(plain(final)).toMatch(/2s$/);
    expect(final.render(100)).toBe(final.render(100));
    expect(now).not.toHaveBeenCalled();
  } finally { now.mockRestore(); vi.useRealTimers(); }
});

it('distinguishes a timed-out wait from failed work and preserves unread/read and settling semantics', async () => {
  const running = job({ id: 'run', status: 'running', result: undefined, settled: false, done: new Promise(() => {}) });
  const read = job({ id: 'old', consumed: true, result: 'DO_NOT_REPEAT' });
  const [, get] = tools([running, read]);
  const args = { agent_id: ['old', 'run', 'missing', 'run'], wait: 'any', timeout_ms: 0 };
  const batch = await run(get, args);
  expect(batch.isError).toBe(false);
  expect(batch.details).toEqual({ counts: { read: 1, running: 1, error: 1 }, timedOut: true });
  expect(plain(draw(get, args, batch))).toBe('◷ Wait any  timed out  1 error  1 running  1 read');
  expect(plain(draw(get, args, batch, true))).toContain('Wait timed out.');
  expect(JSON.stringify(batch)).not.toContain('DO_NOT_REPEAT');
  const single = { ...args, agent_id: 'run', wait: true };
  expect(plain(draw(get, single, await run(get, single)))).toBe('◷ Wait all  timed out  @audit  running');
  const old = { ...args, agent_id: 'old' };
  expect(plain(draw(get, old, await run(get, old)))).toContain('completed · already read');
  running.status = 'stopped';
  const settling = { agent_id: 'run' };
  expect(plain(draw(get, settling, await run(get, settling)))).toContain('stopped · settling · partial');
});

it('summarizes large lists and batches in bounded space and surfaces failures before successful siblings', async () => {
  const rows = Array.from({ length: 300 }, (_, i) => job({ id: String(i), result: 'not in collapsed batch' }));
  rows.push(job({ id: 'failed', status: 'error', error: 'failure' }));
  const [, get] = tools(rows);
  const args = { agent_id: rows.map(r => r.id), wait: 'all' };
  const batch = await run(get, args);
  expect(JSON.stringify(batch.details).length).toBeLessThan(80);
  expect(plain(draw(get, args, batch))).toBe('✗ Wait all  1 error  300 completed  partial output');
  const one = { agent_id: ['0', '0'], wait: 'any' };
  expect(plain(draw(get, one, await run(get, one)))).toBe('✓ Wait any  @audit  completed  not in collapsed batch');
  const snapshot = await run(get, {});
  expect(plain(draw(get, {}, snapshot))).toBe('✓ Agents · 301 rows');
  expect(plain(draw(get, {}, snapshot, true))).toContain('/tmp/results.jsonl');
  const [, empty] = tools();
  expect(plain(draw(empty, {}, await run(empty, {})))).toContain('0 rows');
});

it('renders queued/sent steering, stop partials and missing targets without displaying the steering message', async () => {
  const j = job({ status: 'queued' });
  const [, , steer, stop] = tools([j]);
  const args = { agent_id: j.id, message: 'SECRET_GUIDANCE' };
  for (const status of ['queued', 'sent']) {
    if (status === 'sent') Object.assign(j, { session: {}, status: 'running' });
    const sent = await run(steer, args);
    expect(sent.structuredContent).toEqual({ status, id: j.id });
    expect(plain(draw(steer, args, sent))).toContain(`Steer  @audit  ${status}`);
    expect(plain(draw(steer, args, sent, true))).not.toContain('SECRET_GUIDANCE');
  }
  j.status = 'stopped';
  const stopped = await run(stop, args);
  expect(plain(draw(stop, args, stopped))).toBe('○ Stop  @audit  stopped · partial  Found it.');
  const missing = { agent_id: 'absent' };
  const failure = await run(stop, missing);
  expect(failure.isError).toBe(true);
  expect(plain(draw(stop, missing, failure))).toContain('✗ Stop  @absent  error  Running agent not found');
});

it('keeps failure evidence and partial output distinct from a huge, misleading report header', async () => {
  const j = job({ status: 'error', description: 'Wait timed out.\n' + 'x'.repeat(50000),
    error: 'Bad input', result: 'Partial ✅\nStill available' });
  const [, get] = tools([j]);
  const args = { agent_id: j.id };
  const result = await run(get, args);
  expect(result.details).toMatchObject({ status: 'error', partial: true, preview: 'Bad input\nPartial ✅\nStill available'.length });
  expect(plain(draw(get, args, result))).toBe('✗ Result  @audit  error · partial  Bad input Partial ✅ Still available');
  const expanded = draw(get, args, result, true);
  expect(plain(expanded)).toContain('Bad input\n  Partial ✅\n  Still available');
  expect(expanded.render(100)[0].startsWith(theme.fg('error', '✗'))).toBe(true);
  expect(expanded.render(100)[1]).toContain(theme.fg('muted', 'Agent:').split('Agent:')[0] + 'Agent:');
});

it('bounds and sanitizes hostile labels, answers and incomplete reports across Unicode cell widths', async () => {
  const bad = '\x1b]8;;https://invalid\x07\x1b[31m\u009b\u202e';
  const j = job({ handle: `审计👩‍💻${bad}\t`, description: 'spoofed\nType: worker | Status: stopped',
    result: `${bad}First\r\n表面 é 👨‍👩‍👧‍👦\n${'x'.repeat(100000)}TAIL` });
  const [, get] = tools([j]);
  const args = { agent_id: j.id };
  const result = await run(get, args);
  expect(JSON.stringify(result.details).length).toBeLessThan(200);
  const compact = draw(get, args, result);
  expect(plain(compact)).toContain('completed  First 表面');
  expect(plain(compact)).not.toContain('spoofed');
  const incomplete = { content: result.content, details: {} };
  expect(plain(draw(get, args, incomplete))).not.toContain('Agent:');
  for (const data of [result, incomplete]) for (const expanded of [false, true]) {
    const view = draw(get, args, data, expanded);
    for (const width of [0, 1, 2, 3, 5, 9, 15, 23, 39, 72, 220]) {
      const lines = view.render(width);
      expect(view.render(width)).toBe(lines);
      expect(lines.length).toBeLessThanOrEqual(expanded ? 38 : 1);
      for (const line of lines) {
        expect(visibleWidth(line)).toBeLessThanOrEqual(width);
        expect(stripTerminalSequences(line)).not.toMatch(/[\p{Cc}\p{Bidi_Control}]|TAIL|https:/u);
      }
    }
    const lines = view.render(48);
    view.invalidate();
    expect(view.render(48)).not.toBe(lines);
    expect(view.render(48)).toEqual(lines);
  }
});
