import { DEFAULT_MAX_BYTES, initTheme, Theme, ToolExecutionComponent } from '@earendil-works/pi-coding-agent';
import { stripTerminalSequences, visibleWidth } from '@earendil-works/pi-tui';
import { expect, it, vi } from 'vitest';
import * as tui from '@earendil-works/pi-tui';
import * as display from '../../src/shared/activity.ts';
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
  expect(draw('send', { to: 'id', input: 'SECRET' }, { id: 'id' }).collapsed).toBe('✓ Sent · id');
  expect(draw('stop', { id: 'id' }, { id: 'id' }).collapsed).toBe('✓ Stop requested · id');
});

it.each(['SECRET', 'SECRET'.padEnd(238, 'a'), 'SECRET'.padEnd(239, 'a'), 'SECRET\n' + 'more text\n'.repeat(1000)])(
  'recognizes rejected prompts before taking a first-line preview (case %#)',
  prompt => {
    for (const tail of ['', '\nReceived arguments: SECRET', '\n\nReceived arguments:\n' + JSON.stringify({ prompt })]) {
      const reason = `${prompt} failed validation${tail}`;
      expect(draw('agent_run', { prompt }, reason, true).collapsed).toBe('✗ Agent failed');
    }
  }
);

it('shows launch limits and ordinary failures but never dumps rejected arguments', () => {
  expect(draw('agent_run', { description: 'Audit', max_minutes: 1.5 }, { id: 'a' }).collapsed).toBe(
    '↗ Audit · 1m 30s limit'
  );
  expect(draw('job_run', { label: 'Integration tests', notify: true, timeoutSeconds: 600 }, { id: 'j' }).collapsed).toBe(
    '↗ Integration tests · notify when done · 10m 0s limit'
  );
  expect(draw('send', { input: 'SECRET' }, 'Process closed: j', true).collapsed).toBe('✗ Send failed · Process closed: j');
  expect(draw('wait', {}, 'Choose completionOf or messageFrom.', true).collapsed).toContain('Choose completionOf');
  expect(draw('stop', {}, 'Unknown or uncontrolled process: j', true).collapsed).toContain('Unknown or uncontrolled');
  expect(draw('agent_run', { prompt: 'SECRET' }, 'No resumable agent session.', true).collapsed).toContain('No resumable');
  expect(draw('job_run', { command: 'SECRET' }, 'invalid: stdin requires a Bash command', true).collapsed).toContain('stdin requires');
  for (const text of [
    'Validation failed for tool "send":\nReceived arguments:\n{"input":"SECRET"}',
    'Invalid arguments for tool "send": SECRET',
  ])
    expect(draw('send', {}, text, true).collapsed).toBe('✗ Send failed · Invalid tool input');
  expect(draw('send', { input: 'SECRET' }, 'Rejected SECRET', true).collapsed).not.toContain('SECRET');
  expect(draw('job_run', { code: 'SECRET' }, 'Failed: SECRET', true).collapsed).not.toContain('SECRET');
});

it.each(['n', 'is', 'nothing', 'No\n', 'No', 'process', 'this ID'])('keeps send diagnostics independent of input %j', input => {
  const reason = 'No live process with this ID on this branch: missing-process';
  expect(draw('send', { input }, reason, true).collapsed).toBe(`✗ Send failed · ${reason}`);
});

it('shows the bounded first diagnostic line, not subsequent argument text', () => {
  const reason = 'No resumable agent session.';
  const text = `${reason}\nReceived arguments:\n{"prompt":"agent"}`;
  expect(draw('agent_run', { prompt: 'agent' }, text, true).collapsed).toBe(`✗ Agent failed · ${reason}`);
  expect(draw('job_run', { command: 'stdin' }, 'invalid: stdin requires a Bash command', true).collapsed).toContain(
    'invalid: stdin requires a Bash command'
  );
});

it('shows validation reasons for whitespace commands but hides quoted input', () => {
  const reason = 'invalid: supply exactly one non-empty command or code';
  expect(draw('job_run', { command: ' ' }, reason, true).collapsed).toBe(`✗ Job failed · ${reason}`);
  expect(draw('send', { input: 'n' }, 'Rejected "n"', true).collapsed).toBe('✗ Send failed');
  expect(draw('send', { input: 'private [a+b]' }, 'Rejected: private [a+b]', true).collapsed).toBe('✗ Send failed');
});

it.each(['agent_run', 'job_run'] as const)('reserves the launch limit for long %s labels', name => {
  const description = 'Review the authentication service changes for regressions in token and session handling';
  const args = name === 'agent_run' ? { description, notify: false, max_minutes: 12 } : { label: description, timeoutSeconds: 720 };
  const result = { content: [{ type: 'text', text: '{"id":"a"}' }] };
  const card = processCard(name).renderResult!(result as never, {} as never, theme as never, { args } as never);
  for (const width of [26, 80, 100, 130]) {
    const lines = card.render(width);
    expect(card.render(width)).toBe(lines);
    expect(lines).toHaveLength(1);
    expect(visibleWidth(lines[0])).toBeLessThanOrEqual(width);
    expect(stripTerminalSequences(lines[0])).toMatch(/^↗ Review .* · 12m 0s limit$/);
  }
  expect(draw(name, args, { id: 'a' }).expanded).toMatch(name === 'agent_run' ? /12m 0s\s+limit,\s+then 1m to finish/ : /12m 0s\s+limit/);
});

it.each([5000, '5000'])('counts from execution on natural Pi redraws with timeout %j', timeout_ms => {
  initTheme('dark', false);
  const clock = vi.spyOn(Date, 'now').mockReturnValue(0);
  try {
    const names = vi.fn((id: string) => id === 'j' ? 'Integration tests' : 'Parser');
    const args = { completionOf: ['j', 'a'], timeout_ms };
    const ui = { requestRender() {} } as never;
    const card = new ToolExecutionComponent('wait', 'test', args, {}, processCard('wait', names), ui, '.');
    const frame = (width = 80) => card.render(width).map(s => stripTerminalSequences(s).trim()).join('\n');
    expect(frame()).not.toContain('left');
    clock.mockReturnValue(9000);
    card.markExecutionStarted();
    expect(frame()).toContain('… Wait · Integration tests, Parser · 5s left');
    clock.mockReturnValue(10100);
    expect(frame()).toContain('4s left');
    expect(frame(26)).toContain('4s left');
    for (const width of [1, 3, 10, 52]) expect(visibleWidth(frame(width))).toBeLessThanOrEqual(width);
    card.setExpanded(true);
    clock.mockReturnValue(13000);
    card.invalidate();
    expect(frame()).toContain('1s left');
    card.setExpanded(false);
    clock.mockReturnValue(15000);
    expect(frame()).toContain('0s left');
    expect(names).toHaveBeenCalledTimes(2);
    card.updateResult({ content: [{ type: 'text', text: '{"event":"timeout"}' }], isError: false });
    expect(frame()).not.toContain('left');
  } finally {
    clock.mockRestore();
  }
});

it('recolours cached cards when Pi changes the palette but keeps the same accent', () => {
  const palette = (error: number, muted: number) =>
    new Theme(
      { accent: 140, error, muted, text: 15, dim: 8, thinkingXhigh: 13 } as ConstructorParameters<typeof Theme>[0],
      { selectedBg: 0 } as ConstructorParameters<typeof Theme>[1],
      '256color'
    );
  let current = palette(174, 145);
  const proxy = new Proxy(current, { get: (_, key) => Reflect.get(current, key) });
  const tool = processCard('send');
  const ctx = { state: {}, isError: true };
  const content = [{ type: 'text', text: 'Process closed' }];
  const render = () => tool.renderResult!({ content } as never, { expanded: false } as never, proxy, ctx as never);
  const card = render();
  Object.assign(ctx, { lastComponent: card });
  expect(render()).toBe(card);
  expect(card.render(80)[0]).toContain(current.fg('error', '✗ '));
  current = palette(204, 109);
  card.invalidate();
  expect(render().render(80)[0]).toBe(current.fg('error', '✗ ') + current.fg('muted', 'Send failed · Process closed'));
});

it.each([3824, 4096])('previews each earlier answer independently of a %i-character final answer', length => {
  const earlierAnswers = ['A'.repeat(5612), 'B'.repeat(5051)];
  const results = [{ id: 'a', state: 'completed', result: 'C'.repeat(length), earlierAnswers }];
  const { expanded } = draw('wait', {}, { event: 'ready', results });
  const text = expanded.replace(/\s/g, '');
  expect(text).toContain('C'.repeat(3800));
  expect(text).toContain('Earlieranswer1:' + 'A'.repeat(4096) + '…');
  expect(text).toContain('Earlieranswer2:' + 'B'.repeat(4096) + '…');
});

it('keeps the log tail and later failures visible in a bounded expanded wait', () => {
  const build = { id: 'j', name: 'Build', state: 'finished', reason: 'exit', exitCode: 0,
    outputFile: '/tmp/build.log', output: 'START' + '\x1b[31mxxx'.repeat(1500) + '\n\x1b[32mBuild completed.\x1b[0m' };
  const review = { id: 'a', name: 'Review', state: 'completed', result: 'Verdict: ' + 'y'.repeat(8000) };
  const failure = { id: 'b', name: 'Tests', state: 'finished', reason: 'exit', exitCode: 2, output: 'Missing fixture' };
  for (const results of [[build], [build, review, failure]]) {
    const content = [{ type: 'text', text: JSON.stringify({ event: 'ready', results }) }];
    expect(Buffer.byteLength(content[0].text)).toBeLessThan(DEFAULT_MAX_BYTES - 64);
    const card = processCard('wait').renderResult!({ content } as never, { expanded: true } as never, theme as never, {} as never);
    for (const width of [20, 40, 100]) {
      const lines = card.render(width);
      expect(lines.every(s => visibleWidth(s) <= width)).toBe(true);
      const text = lines.join('').replace(/\s/g, '');
      expect(text.length).toBeLessThan(4200);
      expect(text).not.toContain('START');
      expect(text).toMatch(/Log:\/tmp\/build\.log…x+Buildcompleted/);
      if (results.length > 1) expect(text).toMatch(/Verdict:y+…Tests·exit2ID:bMissingfixture/);
    }
  }
});

it('bounds answer sanitizing and never shows a hyperlink target across a preview cut', () => {
  const make: typeof import('../../src/shared/cards.cjs') = display.fresh('./cards.cjs');
  const plain = vi.fn(display.plain), strip = vi.fn(stripTerminalSequences);
  const tool = make({ ...tui, stripTerminalSequences: strip }, { ...display, plain }).processCard('wait');
  const result = 'Start \x1b(BFinding: ' + 'x'.repeat(4000) + '\x1b]8;;private-' + 'y'.repeat(20000) + '\x07link';
  const content = [{ type: 'text', text: JSON.stringify({ event: 'ready', results: [{ id: 'a', result }] }) }];
  const card = tool.renderResult!({ content } as never, { expanded: true } as never, theme as never, {} as never);
  expect(card.render(80).join('').replace(/\s/g, '')).toMatch(/Finding:x+…$/);
  expect(plain).toHaveBeenCalled();
  expect([...plain.mock.calls, ...strip.mock.calls].every(([s]) => String(s).length <= 4096)).toBe(true);
});

it('does not let an unfinished log escape hide another job', () => {
  const results = [
    { id: 'a', state: 'finished', output: 'before\x1b]0;title\nCause' },
    { id: 'b', state: 'error', error: 'Important failure' },
    { id: 'c', state: 'finished', output: '\x07after' },
  ];
  expect(draw('wait', {}, { event: 'ready', results }).expanded).toMatch(/Cause[\s\S]*Important failure/);
});

it('shares the preview between verbose errors and later failed jobs', () => {
  const results = [
    { id: 'a', state: 'error', error: 'First: ' + 'x'.repeat(4200), outputFileError: 'Disk full' },
    { id: 'b', name: 'Tests', state: 'finished', reason: 'exit', exitCode: 2, output: 'Missing fixture' },
  ];
  const { expanded } = draw('wait', {}, { event: 'ready', results });
  expect(expanded.replace(/\s/g, '')).toMatch(/First:x+…DiskfullTests·exit2ID:bMissingfixture/);
});

it('leaves room for diagnostics when other processes have little or no output', () => {
  const job = { id: 'build', state: 'finished', output: 'x'.repeat(2000) + 'Cause: missing input\n' + 'y'.repeat(2800) };
  const others = [{ id: 'done', state: 'completed', result: 'OK' }, { id: 'next', state: 'running' }];
  for (const results of [[job, ...others], [...others, job]]) {
    const { expanded } = draw('wait', {}, { event: 'ready', results });
    expect(expanded.replace(/\s/g, '')).toContain('Cause:missinginput');
  }
});

it('identifies earlier answers from later rows after a long job log', () => {
  const results = [
    { id: 'log', state: 'finished', output: 'X'.repeat(5000) },
    { id: 'review', state: 'error', earlierAnswers: ['Initial report'] },
  ];
  const { expanded } = draw('wait', {}, { event: 'ready', results });
  expect(expanded).toMatch(/review\s+Earlier answer 1: Initial report/);
});

it('shows earlier answers separately on expanded results and notices, even after a failure', () => {
  const earlierAnswers = ['First draft', 'Second draft'];
  const completed = { state: 'completed', earlierAnswers, result: 'Final draft' };
  const failed = { state: 'error', earlierAnswers, error: 'Empty final turn' };
  for (const completion of [completed, failed]) {
    for (const value of [{ results: [{ id: 'a', ...completion }] }, { message: { from: 'a', completion } }]) {
      const card = draw('wait', {}, { event: 'ready', ...value });
      expect(card.collapsed).not.toContain('draft');
      expect(card.expanded).toMatch(/Earlier answer 1: First draft[\s\S]*Earlier answer 2: Second draft/);
      expect(card.expanded).toContain('result' in completion ? completion.result : completion.error);
    }
  }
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
  for (const timeout_ms of [0, '0']) expect(draw('wait', { timeout_ms }, timeout).collapsed).toBe('○ Parser · running');
  expect(draw('wait', {}, { event: 'closed' }).collapsed).toBe('○ Sender unavailable');
  const any = draw('wait', {}, { event: 'ready', results: [running, failed] });
  expect(any.collapsed).toBe('✗ 1/2 finished · 1 with errors');
  expect(any.expanded).toMatch(/ID: a *\n *\nFormat · exit 7/);
  expect(any.expanded).toMatch(/Format · exit 7[\s\S]*bad field/);
  expect(draw('wait', {}, { event: 'ready', results: [{ ...failed, reason: 'cancelled' }] }).collapsed).toMatch(/^○ Format/);
  const completion = { name: 'Parser', state: 'completed', limit: 'time' };
  const notice = { event: 'ready', message: { from: 'a', completion } };
  expect(draw('wait', {}, notice).collapsed).toBe('✓ Parser · completed after time warning');
  expect(draw('send', { input: null }, { id: 'a' }).collapsed).toBe('✓ Input closed · a');
});

it('distinguishes a stop in progress from a completed stop and a log problem from a failed command', () => {
  const job = { name: 'Build', state: 'stopping', reason: 'cancelled' };
  const poll = draw('wait', { timeout_ms: 0 }, { event: 'timeout', results: [job] });
  expect(poll.collapsed).toBe('○ Build · stopping');
  const done = { ...job, state: 'finished', reason: 'exit', exitCode: 0, outputFileError: 'Disk full' };
  const result = draw('wait', {}, { event: 'ready', results: [done] });
  expect(result.collapsed).toBe('✓ Build · exit 0 · output file error');
  expect(result.expanded).toContain('Disk full');
  const replay = { ...done, exitCode: '7\n\x1b[31mred\u202e' };
  expect(draw('wait', {}, { event: 'ready', results: [replay] }).collapsed).toContain('exit 7 red');
});

it('counts logical agent completions separately from stops that are still unwinding', () => {
  const stopped = { id: 'a', state: 'stopped', settling: true };
  const job = { id: 'j', state: 'finished', reason: 'exit', exitCode: 0 };
  const poll = draw('wait', { timeout_ms: 0 }, { event: 'timeout', results: [job, stopped] });
  expect(poll.collapsed).toBe('○ 1/2 finished');
  expect(poll.expanded).toContain('a · stopped · cleanup pending');
  for (const settling of [true, undefined]) {
    const results = [job, { ...stopped, settling, completedAt: 123 }];
    expect(draw('wait', {}, { event: 'ready', results }).collapsed).toBe('○ 2/2 finished · 1 stopped');
  }
  expect(draw('wait', {}, { event: 'ready', count: 1000, truncated: true }).collapsed).toBe('○ 1000 processes · summary only');
});

it('distinguishes successful wrap-up and failed work in a batch of process notices', async () => {
  const { renderMail } = await import('../../src/shared/cards.ts');
  let renderer!: import('@earendil-works/pi-coding-agent').MessageRenderer;
  renderMail(
    { registerMessageRenderer: (_: string, render: typeof renderer) => (renderer = render) } as never,
    'mail',
    () => ({ content: '' })
  );
  const parser = {
    from: 'a',
    invocation: 2,
    completion: {
      name: 'Parser',
      state: 'completed',
      limit: 'time',
      result: 'Zero is valid.',
      earlierAnswers: ['Initial report'],
    },
  };
  const check = {
    from: 'b',
    completion: { label: 'Format', state: 'finished', reason: 'exit', exitCode: 7, output: 'A\n\x1b[31mB\u202e' },
  };
  const show = (rows: object[], expanded = false) => {
    const content = rows.map(o => JSON.stringify(o)).join('\n');
    return renderer({ content } as never, { expanded } as never, theme as never)!
      .render(48)
      .map(s => stripTerminalSequences(s).trim())
      .join('\n');
  };
  for (const [reason, title] of [['timeout', '◷ timed out'], ['cancelled', '○ stopped'], ['cleanup_error', '✗ cleanup failed']]) {
    const completion = { state: 'finished', reason, signal: 'SIGKILL', outputFileError: 'Disk full' };
    const row = { from: 'job', completion };
    expect(show([row])).toBe(title + ' · SIGKILL · output file error');
    expect(show([row], true)).toContain('Disk full');
    const card = draw('wait', {}, { event: 'ready', results: [completion] });
    expect(card.collapsed).toBe(title + ' · SIGKILL · output file error');
    expect(card.expanded).toContain('Disk full');
  }
  expect(show([parser])).toBe('✓ Parser · completed after time warning');
  expect(show([parser, check])).toBe('✗ 2 messages · 1 with errors');
  const usage = { from: 'j', completion: { reason: 'completed', error: 'Could not record usage' } };
  expect(show([parser, usage])).toBe('✗ 2 messages · 1 with errors');
  expect(show([parser, usage], true)).toContain('Could not record usage');
  expect(show([parser, check], true)).toContain(
    'ID: a · run 2\nZero is valid.\nEarlier answer 1: Initial report\n\n✗ Format · exit 7\nID: b\nA\nB'
  );
});
