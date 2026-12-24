import assert from 'node:assert/strict';
import { rename, stat, writeFile } from 'node:fs/promises';
import test from 'node:test';
import { DEFAULT_MAX_BYTES } from '@earendil-works/pi-coding-agent';
import { setup } from './harness.mjs';
import { capResult } from '../../src/jobs/output.cjs';

const size = value => Buffer.byteLength(JSON.stringify(value));
// What `wait` returns for one job.
const reply = row => ({ event: 'timeout', results: [row] });

test('escaped output keeps the longest tail that fits, with or without a log', () => {
  for (const [kind, piece] of Object.entries({ quote: '"', backslash: '\\', control: '\x01', emoji: '🌱', mixed: '"🌱\b\t\n\f\r' })) {
    for (const file of [{ outputFile: '/tmp/log' }, { outputFileError: 'ENOSPC' }]) {
      const output = piece.repeat(Math.floor((DEFAULT_MAX_BYTES - 8) / Buffer.byteLength(piece))) + 'SENTINEL';
      const row = { id: 'job', name: 'L'.repeat(250), output, ...file };
      const r = capResult(row);
      assert.equal(row.output, output);
      assert(output.endsWith(r.output) && r.output.endsWith('SENTINEL'), kind);
      assert(r.output.isWellFormed(), kind);
      assert.equal(r.truncated, true);
      assert(size(reply(r)) <= DEFAULT_MAX_BYTES, kind);
      assert(size(reply(r)) > DEFAULT_MAX_BYTES - 6, `${kind} preview is needlessly short`);
    }
  }
  const small = { output: 'ok' };
  assert.equal(capResult(small), small);
  assert.equal(capResult({ error: 'e'.repeat(DEFAULT_MAX_BYTES), output: 'x' }).output, '');
});

test('a failed read reports its error without losing the log', async t => {
  const f = await setup(t);
  const before = f.manager.appendCustomEntry('before', {});
  f.manager.appendCustomEntry('launch', {});
  const id = await f.start('printf important');
  const { outputFile: file } = await f.end(id);
  await rename(file, file + '.away');
  const failed = await f.read(id);
  assert.match(failed.outputFileError, /ENOENT/);
  assert.equal(failed.outputFile, file);
  assert.equal(failed.outputIncomplete, false);
  await rename(file + '.away', file);
  const restored = await f.read(id);
  assert.equal(restored.output, 'important');
  assert.equal(restored.outputFileError, undefined);
  assert.equal(restored.outputIncomplete, false);

  await writeFile(file, 'short');
  assert.match((await f.read(id)).outputFileError, /output file is shorter than expected/);
  f.manager.branch(before);
  await f.emit('session_tree');
  await assert.rejects(stat(file), { code: 'ENOENT' });
});
