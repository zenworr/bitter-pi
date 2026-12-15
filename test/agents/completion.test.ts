import { DEFAULT_MAX_BYTES } from '@earendil-works/pi-coding-agent';
import { expect, it } from 'vitest';
import { Agents } from '../../src/agents/agents.ts';
import { completion, snapshot } from '../../src/agents/records.ts';
import type { Job } from '../../src/agents/types.ts';

const job = (extra: Partial<Job> = {}) => ({
  id: '01234567-1234-567', type: 'worker', status: 'completed', startedAt: 1, completedAt: 2,
  description: 'UI only', sessionFile: 'PRIVATE', ...extra,
} as Job);

it('sends whole answers or IDs and preserves short errors without promoting partial text', () => {
  const result = 'π\n<test>🌱';
  const { content } = completion([job({ result }), job({ id: 'b', status: 'error', partial: true,
    result: '🌱'.repeat(300), error: 'interrupted' })]);
  expect(content.split('\n').map(s => JSON.parse(s))).toEqual([
    { agent: 'worker', id: '01234567-1234-567', status: 'completed', result },
    { agent: 'worker', id: 'b', status: 'error', partial: true, error: 'interrupted', truncated: true },
  ]);
});

it('a saved read suppresses only its own parked completion after eviction', () => {
  const app = new Agents({} as ConstructorParameters<typeof Agents>[0]);
  const run = job({ done: Promise.resolve(), settled: true });
  const other = job({ ...run, startedAt: 2 });
  const sibling = job({ ...run, anchor: 'elsewhere' });
  const saved = snapshot(run);
  app.pending = new Set([run, other, sibling]);
  app.jobs.set(run.id, run);
  app.evict();
  expect(app.jobs.size).toBe(0);
  expect(app.consume(saved)).toBe(true);
  expect(app.records.read.has(saved)).toBe(true);
  expect([...app.pending]).toEqual([other, sibling]);
});

it('bounds large batches and pathological labels without clipping JSON', () => {
  const jobs = Array.from({ length: 1024 }, (_, n) => job({ id: String(n).padStart(17, '0'), result: 'x'.repeat(1500) }));
  for (const batch of [jobs, [job({ type: 'x'.repeat(DEFAULT_MAX_BYTES) })]]) {
    const { content } = completion(batch);
    expect(Buffer.byteLength(content)).toBeLessThanOrEqual(DEFAULT_MAX_BYTES);
    expect(JSON.parse(content)).toEqual({ agents: batch.map(j => j.id), truncated: true });
  }
  expect(JSON.parse(completion([...jobs, ...jobs, ...jobs]).content)).toEqual({ finished: 3072, truncated: true, list: 'get_subagent_result' });
});
