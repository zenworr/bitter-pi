import { createEventBus, type ExtensionAPI, type MessageRenderer, type MessageRenderOptions, Theme } from '@earendil-works/pi-coding-agent';
import { stripTerminalSequences, visibleWidth } from '@earendil-works/pi-tui';
import { expect, it, vi } from 'vitest';
import agents from '../../src/agents/index.ts';
import { noticeType } from '../../src/agents/records.ts';

const theme = new Theme(
  { success: 2, error: 1, warning: 3, muted: 7, accent: 12, text: 15, dim: 8, thinkingXhigh: 13 } as ConstructorParameters<
    typeof Theme
  >[0],
  { selectedBg: 0 } as ConstructorParameters<typeof Theme>[1],
  '256color'
);
const registerMessageRenderer = vi.fn<(name: string, render: MessageRenderer) => void>();
agents({ events: createEventBus(), on: vi.fn(), registerCommand: vi.fn(), registerTool: vi.fn(), registerMessageRenderer } as unknown as ExtensionAPI);
const render = registerMessageRenderer.mock.calls.find(([name]) => name === noticeType)![1];

it('lists interrupted tasks in one row and expands to the recovery details', () => {
  const msg = {
    role: 'custom' as const, customType: noticeType, timestamp: 2, display: true,
    content: '{"id":"first"}\n{"id":"second"}',
    details: { id: 'first', lostWork: true, description: 'Review\nchanges', others: [{ id: 'second', description: 'Test' }] },
  };
  const row = render(msg, { expanded: false } as MessageRenderOptions, theme)!;
  expect(stripTerminalSequences(row.render(80)[0]).trim()).toBe('▸ ○ Agents interrupted: Review changes · Test');
  for (const width of [0, 1, 4, 8, 24]) {
    const lines = row.render(width);
    expect(lines).toHaveLength(1);
    expect(visibleWidth(lines[0])).toBeLessThanOrEqual(width);
  }
  const expanded = render(msg, { expanded: true } as MessageRenderOptions, theme)!.render(80);
  expect(expanded.map(s => stripTerminalSequences(s).trim()).join('\n')).toBe('▾ ○ ' + msg.content);
  const click = { type: 'click', button: 'left' } as const;
  expect(row.handleMouse?.({ ...click, button: 'right' } as never)).toBeUndefined();
  expect(row.handleMouse?.(click as never)).toEqual({ handled: true });
  expect(row.render(80)).toEqual(expanded);
  row.handleMouse?.(click as never);
  expect(row.render(80)).toHaveLength(1);
});

it('shows the interruption itself when there is no task description', () => {
  const msg = { role: 'custom' as const, customType: noticeType, timestamp: 2, display: true,
    content: 'Interrupted: job-2. Resume with its ID.', details: { lostWork: true } };
  const [line] = render(msg, { expanded: false } as MessageRenderOptions, theme)!.render(80);
  expect(stripTerminalSequences(line).trim()).toBe('▸ ○ ' + msg.content);
});

it('separates known stops from missing outcomes before expansion', () => {
  const msg = { role: 'custom' as const, customType: noticeType, timestamp: 2, display: true, content: '',
    details: { id: 'a', lostWork: true, description: 'Test', others: [{ id: 'b', unknown: true, description: 'Review' }] } };
  const [line] = render(msg, { expanded: false } as MessageRenderOptions, theme)!.render(80);
  expect(stripTerminalSequences(line).trim()).toBe('▸ ○ Interrupted: Test · Outcome unknown: Review');
});
