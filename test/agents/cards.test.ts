import { stripTerminalSequences, visibleWidth } from '@earendil-works/pi-tui';
import { expect, it } from 'vitest';
import { processCard } from '../../src/shared/cards.ts';

const theme = { fg: (_: string, s: string) => s };
function draw(name: Parameters<typeof processCard>[0], args: object, value: unknown, isError = false) {
  const tool = processCard(name),
    state = {};
  const content = [{ type: 'text', text: isError ? String(value) : JSON.stringify(value) }];
  const ctx = { state, args, isError };
  const render = (expanded = false) =>
    tool.renderResult!({ content } as never, { expanded } as never, theme as never, ctx as never);
  const card = render();
  Object.assign(ctx, { lastComponent: card });
  expect(render()).toBe(card);
  for (const width of [0, 1, 3, 7, 10, 40, 120]) {
    const lines = card.render(width);
    expect(card.render(width)).toBe(lines);
    expect(lines).toHaveLength(1);
    expect(visibleWidth(lines[0])).toBeLessThanOrEqual(width);
    expect(stripTerminalSequences(lines[0])).not.toMatch(/[\p{Cc}\p{Bidi_Control}]/u);
  }
  return { collapsed: card.render(100).join(''), expanded: render(true).render(100).join('\n') };
}

it('distinguishes launch, resume and stop without echoing the task or message', () => {
  const task = { description: 'Audit', prompt: 'SECRET' };
  expect(draw('agent_run', task, { id: 'id', invocation: 1 }).collapsed).toBe('↗ Audit');
  expect(draw('agent_run', { ...task, resume: 'id' }, { id: 'id', invocation: 2 }).collapsed).toMatch(/Audit · run 2/);
  expect(draw('send', { to: 'id', input: 'SECRET' }, { id: 'id' }).collapsed).toBe('✓ Send · id');
  expect(draw('stop', { id: 'id' }, { id: 'id' }).collapsed).toBe('✓ Stop · id');
  expect(draw('agent_run', task, 'SECRET failed validation', true).collapsed).toBe('✗ Agent failed');
});
it('keeps large selections, hostile labels and answers bounded across widths', () => {
  const results = [
    {
      id: 'a',
      name: '界\n\x1b[31mred\u202e',
      kind: 'agent',
      state: 'error',
      error: 'failure',
      result: 'SECRET'.repeat(5000),
    },
  ];
  const failed = draw('wait', {}, { event: 'ready', results });
  expect(failed.collapsed).toMatch(/^✗ 界 red · error/);
  expect(failed.expanded.length).toBeLessThan(5000);
  expect(draw('wait', {}, { event: 'timeout', results: Array(1000).fill({ state: 'running' }) }).collapsed).toContain(
    'Wait timed out · 0/1000 finished'
  );
  expect(draw('wait', {}, { event: 'ready', message: { from: 'A', input: 'SECRET' } }).collapsed).toBe('↳ Message from A');
});

it('separates the outcome of a wait from the outcome of the work', () => {
  const running = { id: 'a', name: 'Parser', state: 'running' };
  const failed = { id: 'b', name: 'Format', state: 'finished', reason: 'exit', exitCode: 7, output: 'bad field\n' };
  const timeout = { event: 'timeout', results: [running] };
  expect(draw('wait', { timeout_ms: 10 }, timeout).collapsed).toBe('◷ Wait timed out · Parser · running');
  expect(draw('wait', { timeout_ms: 0 }, timeout).collapsed).toBe('○ Parser · running');
  expect(draw('wait', {}, { event: 'closed' }).collapsed).toBe('○ Sender closed');
  const any = draw('wait', {}, { event: 'ready', results: [running, failed] });
  expect(any.collapsed).toBe('✗ 1/2 finished · 1 failed');
  expect(any.expanded).toMatch(/Format · exit 7[\s\S]*bad field/);
  expect(draw('wait', {}, { event: 'ready', results: [{ ...failed, reason: 'cancelled' }] }).collapsed).toMatch(/^○ Format/);
  expect(
    draw('wait', {}, { event: 'ready', message: { from: 'a', completion: { name: 'Parser', status: 'steered' } } }).collapsed
  ).toBe('✓ Parser · steered');
  expect(draw('send', { input: null }, { id: 'a' }).collapsed).toBe('✓ Closed stdin · a');
});

it('distinguishes successful wrap-up and failed work in a batch of process notices', async () => {
  const { renderMail } = await import('../../src/shared/cards.ts');
  let draw!: import('@earendil-works/pi-coding-agent').MessageRenderer;
  renderMail(
    { registerMessageRenderer: (_: string, render: typeof draw) => (draw = render) } as never,
    'mail',
    text => text
  );
  const parser = { from: 'a', invocation: 2, completion: { name: 'Parser', status: 'steered', result: 'Zero is valid.' } };
  const check = { from: 'b', completion: { label: 'Format', reason: 'exit', exitCode: 7, output: 'A\n\x1b[31mB\u202e' } };
  const show = (rows: object[], expanded = false) => {
    const content = rows.map(o => JSON.stringify(o)).join('\n');
    return draw({ content } as never, { expanded } as never, theme as never)!
      .render(48)
      .map(s => stripTerminalSequences(s).trim())
      .join('\n');
  };
  expect(show([parser])).toBe('✓ Parser · steered');
  expect(show([parser, check])).toBe('✗ 2 process messages · 1 failed');
  expect(show([parser, check], true)).toMatch(/a · run 2\nZero is valid\.\n\n✗ Format · exit 7\nb\nA\nB/);
});
