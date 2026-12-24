import assert from 'node:assert/strict';
import { rename, stat, writeFile } from 'node:fs/promises';
import test from 'node:test';
import { DEFAULT_MAX_BYTES } from '@earendil-works/pi-coding-agent';
import '../../extensions/jobs.ts';
import { outputFiles } from '../../src/jobs/files.cjs';
import { capResult, readOutput } from '../../src/jobs/output.cjs';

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
  const files = outputFiles();
  t.after(() => files.clear());
  const job = { id: 'build', bytes: 9, tail: Buffer.alloc(0), incomplete: false };
  const out = files.stream(job);
  out.write(Buffer.from('important'));
  await out.close();
  const { file } = job;
  const good = { output: 'important', outputFile: file, outputIncomplete: false };
  assert.deepEqual(readOutput(job), good);
  await rename(file, file + '.away');
  const { outputFileError, ...failed } = readOutput(job);
  assert.match(outputFileError, /ENOENT/);
  assert.deepEqual(failed, { ...good, output: '' });
  await rename(file + '.away', file);
  assert.deepEqual(readOutput(job), good);

  await writeFile(file, 'short');
  assert.match(readOutput(job).outputFileError, /Short job log/);
  // Branch navigation removes the log using the path retained on the job.
  await files.remove(job.file);
  await assert.rejects(stat(file), { code: 'ENOENT' });
});
