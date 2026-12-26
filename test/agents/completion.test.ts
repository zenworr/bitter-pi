import { DEFAULT_MAX_BYTES } from '@earendil-works/pi-coding-agent';
import { expect, it } from 'vitest';
import { delivery } from '../../src/shared/delivery.ts';
import { Inbox } from '../../src/shared/mail.ts';
import { preview, Records } from '../../src/agents/records.ts';
import type { Job } from '../../src/agents/types.ts';

const job = (extra: Partial<Job> = {}) =>
  ({
    id: '01234567-1234-567',
    type: 'worker',
    status: 'completed',
    description: 'UI only',
    sessionFile: 'PRIVATE',
    ...extra,
  }) as Job;

it('sends short answers intact and preserves errors without promoting long partial text', () => {
  const result = 'π\n<test>🌱';
  expect(preview(job({ result }))).toEqual({ name: 'worker', state: 'completed', result });
  const earlierAnswers = ['x'.repeat(3000)];
  expect(preview(job({ result, earlierAnswers }))).toMatchObject({ result, earlierAnswers });
  expect(preview(job({ result, earlierAnswers: ['界'.repeat(1500)] }))).toMatchObject({ truncated: true });
  expect(preview(job({ status: 'error', partial: true, result: '🌱'.repeat(1200), error: 'interrupted' }))).toEqual({
    name: 'worker',
    state: 'error',
    partial: true,
    error: 'interrupted',
    truncated: true,
  });
});

it('bounds large batches and pathological labels without clipping JSON', () => {
  const box = new Inbox();
  const long = '界'.repeat(DEFAULT_MAX_BYTES);
  for (let i = 0; i < 1024; i++)
    box.post({ id: String(i), invocation: 1 } as never, { completion: preview(job({ result: long, handle: long })) });
  const message = delivery({ on() {} } as never, () => box).propose()!;
  expect(Buffer.byteLength(message.content)).toBeLessThanOrEqual(DEFAULT_MAX_BYTES);
  const rows = message.content.split('\n').map(s => JSON.parse(s));
  expect(rows.length).toBeGreaterThan(1);
  for (const [i, row] of rows.entries())
    expect(row).toMatchObject({ from: String(i), invocation: 1, completion: { truncated: true } });
  expect(box.queued.size).toBe(1024);
});

it('marks omitted answers in an interrupted-work notice', () => {
  const records = new Records({} as never);
  const data = job({ notify: true, startedAt: 1, status: 'stopped', stopReason: 'session_end', earlierAnswers: ['earlier'] });
  records.restore({} as never, new Map(), [{ type: 'custom', customType: 'subagents:record', data } as never]);
  expect(JSON.parse(records.lostMessage()!.message.content)).toMatchObject({ state: 'stopped', truncated: true });
});

it('does not claim a stop or a resumable conversation when only a checkpoint survives', () => {
  const records = new Records({} as never);
  const data = job({ notify: true, startedAt: 1, status: 'running' });
  const entries = [{ type: 'custom', customType: 'subagents:record', data } as never];
  records.restore({ sessionManager: { getEntries: () => entries } } as never, new Map(), entries);
  const { content, details } = records.lostMessage()!.message;
  expect(JSON.parse(content)).toEqual({ agent: 'worker', id: data.id, state: 'unknown' });
  expect(details.unknown).toBe(true);
  expect(records.lostMessage()).toBeUndefined();
});
