import assert from 'node:assert/strict';
import test from 'node:test';
import '../../extensions/jobs.ts';
import { appendTail, readOutput, TAIL_BYTES } from '../../src/jobs/output.cjs';

const job = () => ({ bytes: 0, tail: Buffer.alloc(0), incomplete: false });

test('ring retains the exact suffix across wrap, oversized chunks and partial UTF-8 cursors', () => {
  const j = job();
  appendTail(j, Buffer.alloc(TAIL_BYTES - 1, 120));
  const cursor = j.bytes;
  const data = Buffer.from('🌱π\n');
  appendTail(j, data.subarray(0, 3));
  assert.equal(readOutput(j, cursor).cursor, cursor);
  assert.equal(readOutput(j, cursor).output, '');
  appendTail(j, data.subarray(3));
  assert.equal(readOutput(j, cursor).output, '🌱π\n');
  assert.equal(readOutput(j, j.bytes - 2).output, '\n');
  const backing = j.tail;
  for (const n of [TAIL_BYTES, TAIL_BYTES * 3 + 17, 1, 80, 8192]) {
    const chunk = Buffer.alloc(n, 'abc');
    const start = j.bytes;
    appendTail(j, chunk);
    assert.equal(j.tail, backing);
    assert.equal(readOutput(j, j.bytes).output, '');
    assert.equal(readOutput(j, start).output.slice(-80), chunk.subarray(-80).toString());
  }
  assert.equal(readOutput(j).truncated, true);
});

test('capacity is bounded and unread space is not returned; small writes do not recopy the tail', () => {
  const j = job();
  let allocations = 0;
  const piece = Buffer.from('progress\n');
  for (let i = 0; i < 50000; i++) {
    const previous = j.tail;
    appendTail(j, piece);
    if (previous !== j.tail) allocations++;
    if (i < 25 || i % 997 === 0) {
      assert.equal(readOutput(j, j.bytes - piece.length).output, 'progress\n');
      assert.equal(readOutput(j).cursor, j.bytes);
      assert(j.tail.length <= TAIL_BYTES);
    }
  }
  assert(allocations <= 20, `${allocations} backing buffers`);
});
