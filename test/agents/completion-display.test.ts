import { type ExtensionAPI, type MessageRenderer, type MessageRenderOptions, Theme } from '@earendil-works/pi-coding-agent';
import { stripTerminalSequences, visibleWidth } from '@earendil-works/pi-tui';
import { expect, it, vi } from 'vitest';
import agents from '../../src/agents/index.ts';
import { noticeType } from '../../src/agents/records.ts';
import type { Job } from '../../src/agents/types.ts';

const theme = new Theme(
  { success: 2, error: 1, warning: 3, muted: 7, accent: 12, text: 15, dim: 8, thinkingXhigh: 13 } as ConstructorParameters<
    typeof Theme
  >[0],
  { selectedBg: 0 } as ConstructorParameters<typeof Theme>[1],
  '256color'
);
const registerMessageRenderer = vi.fn<(name: string, render: MessageRenderer) => void>();
agents({ on: vi.fn(), registerCommand: vi.fn(), registerTool: vi.fn(), registerMessageRenderer } as unknown as ExtensionAPI);
const render = registerMessageRenderer.mock.calls.find(([name]) => name === noticeType)![1];

function notice(...statuses: Job['status'][]) {
  // Legacy completion entries must remain readable on session replay.
  const [first, ...others] = statuses.map((status, i) => ({
    id: `id-${i}`,
    name: `worker-${i}`,
    status,
    description: 'Review',
    resultPreview: 'Preview',
    durationMs: 134000,
    runTools: 24,
    runTokens: 68000,
  }));
  const receipt = {
    role: 'custom' as const,
    customType: noticeType,
    timestamp: 2,
    display: true,
    content: '',
    details: { ...first, others },
  };
  return (expanded: boolean, width = 100) => render(receipt, { expanded } as MessageRenderOptions, theme)!.render(width);
}

it.each([
  ['completed', '✓', 'success'],
  ['steered', '✓', 'success'],
  ['error', '✗', 'error'],
  ['aborted', '◷', 'warning'],
  ['stopped', '○', 'muted'],
] as const)('leads both views of %s with a themed marker', (status, symbol, color) => {
  const draw = notice(status);
  const [line] = draw(false);
  expect(line.startsWith(theme.fg(color, symbol))).toBe(true);
  expect(stripTerminalSequences(line)).toMatch(new RegExp(`^${symbol} @worker-0  Review +24 tools  68k tok  2m 14s$`));
  const expanded = draw(true);
  expect(expanded[0].startsWith(theme.fg(color, symbol))).toBe(true);
  expect(expanded.map(s => stripTerminalSequences(s).trimEnd())).toEqual([
    `${symbol} @worker-0`,
    `${status} · id-0`,
    'Review',
    'Preview',
  ]);
});

it('prefers run counters and keeps a clean, single row through resizes', () => {
  const details = {
    name: 'scout',
    id: '01234567-1234-567',
    status: 'completed',
    resultPreview: 'private preview',
    description: 'Investigate\n\x1b[31mreload\x1b[0m\tbehavior 🔎',
    durationMs: 134000,
    runTools: 1,
    runTokens: 68000,
    toolUses: 42,
    totalTokens: 99000,
  };
  const msg = { role: 'custom' as const, customType: noticeType, timestamp: 2, display: true, content: details.id, details };
  const row = render(msg, { expanded: false } as MessageRenderOptions, theme)!;
  for (let width = 0; width <= 90; width++) {
    const lines = row.render(width);
    expect(row.render(width)).toBe(lines);
    expect(lines).toHaveLength(1);
    expect(visibleWidth(lines[0])).toBeLessThanOrEqual(width);
    const plain = stripTerminalSequences(lines[0]);
    expect(plain).not.toMatch(/[\r\n\t]|01234567|preview|42 tools|99k|lifetime/);
    if (width) expect(plain.startsWith('✓')).toBe(true);
    if (width >= 8) expect(plain.startsWith('✓ @scout')).toBe(true);
  }
  expect(stripTerminalSequences(row.render(80)[0])).toMatch(
    /^✓ @scout  Investigate reload behavior 🔎 +1 tool  68k tok  2m 14s$/
  );
  const narrow = row.render(24);
  expect(stripTerminalSequences(narrow[0])).toBe('✓ @scout  Inves…  2m 14s');
  row.invalidate();
  expect(row.render(24)).not.toBe(narrow);
  expect(row.render(24)).toEqual(narrow);
});

it('marks interrupted work without hiding the recovery evidence', () => {
  const msg = {
    role: 'custom' as const,
    customType: noticeType,
    timestamp: 2,
    display: true,
    content: 'Interrupted: job-2. Resume with its ID.',
    details: { lostWork: true },
  };
  const [line] = render(msg, { expanded: false } as MessageRenderOptions, theme)!.render(80);
  expect(stripTerminalSequences(line).trim()).toBe('○ ' + msg.content);
  const saved = { ...msg, content: '{"id":"01234567-1234-567"}', details: { lostWork: true, description: 'Review' } };
  const draw = (expanded: boolean) => render(saved, { expanded } as MessageRenderOptions, theme)!.render(80);
  expect(stripTerminalSequences(draw(false)[0]).trim()).toBe('○ Interrupted: Review');
  expect(stripTerminalSequences(draw(true)[0])).toContain(saved.content);
});

it('marks each agent, with non-successes first, and expands in agent order', () => {
  const draw = notice('completed', 'stopped', 'aborted', 'error', 'steered');
  expect(stripTerminalSequences(draw(false)[0])).toContain(
    '✗ @worker-3  ◷ @worker-2  ○ @worker-1  ✓ @worker-0  ✓ @worker-4'
  );
  expect(
    draw(true)
      .map(s => stripTerminalSequences(s).trimEnd())
      .filter(s => s.includes('@'))
  ).toEqual(['✓ @worker-0', '○ @worker-1', '◷ @worker-2', '✗ @worker-3', '✓ @worker-4']);
  const narrow = draw(false, 8);
  expect(narrow).toHaveLength(1);
  expect(visibleWidth(narrow[0])).toBeLessThanOrEqual(8);
  expect(stripTerminalSequences(narrow[0])).toMatch(/^✗ @wo/);
});
