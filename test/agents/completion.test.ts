import { DEFAULT_MAX_BYTES } from '@earendil-works/pi-coding-agent';
import { expect, it } from 'vitest';
import { delivery } from '../../src/shared/delivery.ts';
import { Inbox } from '../../src/shared/mail.ts';
import { preview } from '../../src/agents/records.ts';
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
  expect(preview(job({ result }))).toEqual({ name: 'worker', status: 'completed', result });
  expect(preview(job({ status: 'error', partial: true, result: '🌱'.repeat(300), error: 'interrupted' }))).toEqual({
    name: 'worker',
    status: 'error',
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
