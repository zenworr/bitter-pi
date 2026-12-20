import { truncateTail, DEFAULT_MAX_BYTES, DEFAULT_MAX_LINES } from '@earendil-works/pi-coding-agent';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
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
      assert.ok(readOutput(j).output.trimEnd().endsWith('progress'));
      assert(j.tail.length <= TAIL_BYTES);
    }
  }
  assert(allocations <= 20, `${allocations} backing buffers`);
});

test('dense live and released tails agree with Pi across line, byte and UTF-8 boundaries', t => {
  const dir = mkdtempSync(join(tmpdir(), 'tail-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'out');
  const n = DEFAULT_MAX_LINES;
  for (const data of [
    'π\n'.repeat(n), 'π\n'.repeat(n) + 'x', 'π\n'.repeat(n + 1), '\n'.repeat(n + 1),
    'xy\r\n'.repeat(60000), 'cat\n'.repeat(n) + '🌱',
    'a\n' + 'x'.repeat(DEFAULT_MAX_BYTES - n + 1) + '\n'.repeat(n),
    'a\n' + 'x'.repeat(DEFAULT_MAX_BYTES - n + 2) + '\n'.repeat(n),
    Buffer.concat([Buffer.alloc(40000, 255), Buffer.alloc(n, 10)]),
    'ok' + ' '.repeat(130000) + '\n \n', 'x'.repeat(80000) + '\n \n', '🌱'.repeat(35000),
    Buffer.concat([Buffer.from('x'.repeat(90000)), Buffer.alloc(51204, 128), Buffer.from('ok')]),
  ]) {
    const bytes = Buffer.from(data), j = job();
    appendTail(j, bytes);
    const expected = truncateTail(bytes.subarray(-TAIL_BYTES).toString());
    const check = () => {
      const result = readOutput(j);
      assert.equal(result.output, expected.content);
      assert.equal(!!result.truncated, expected.truncated);
    };
    check();
    writeFileSync(file, bytes);
    j.tail = Buffer.alloc(0); j.file = file;
    check();
  }
});

test('last safe suffix boundary still truncates after an LF and split code point', () => {
  const j = job();
  appendTail(j, Buffer.concat([Buffer.alloc(TAIL_BYTES, 32), Buffer.from('x'),
    Buffer.alloc(DEFAULT_MAX_BYTES, 32), Buffer.from([10, 240, 153, 143])]));
  assert.deepEqual(readOutput(j), {
    output: ' '.repeat(DEFAULT_MAX_BYTES), truncated: true, outputIncomplete: false,
  });
});
