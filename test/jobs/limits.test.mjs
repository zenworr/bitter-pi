import test from 'node:test';
import assert from 'node:assert/strict';
import '../../extensions/jobs.ts';
import { render } from '../../src/jobs/notices.cjs';
import { appendTail } from '../../src/jobs/output.cjs';
import { delivery } from '../../src/shared/delivery.ts';
import { Inbox } from '../../src/shared/mail.ts';

function pending(id, output) {
  const job = { id: `job_${id}`, state: 'finished', reason: 'exit', exitCode: 0, signal: null, bytes: 0, tail: Buffer.alloc(0), incomplete: false };
  appendTail(job, Buffer.from(output));
  return job;
}
function batches(jobs) {
  const box = new Inbox();
  for (const job of jobs) box.post(job, {completion:render(job)});
  const result = [];
  while (box.queued.size) {
    const d = delivery({ on() {} }, () => box);
    const {content} = d.propose();
    assert.ok(Buffer.byteLength(content) <= 50 * 1024);
    const batch = content.split('\n').map(line => JSON.parse(line).completion);
    for (let i=0;i<batch.length;i++) box.remove(box.first());
    result.push(batch);
  }
  return result;
}

test('budget bytes, not job count: over 128 small notices fit in one batch', () => {
  const jobs = Array.from({length:220}, (_,i) => pending(i, String(i)));
  const rows = batches(jobs);
  assert.equal(rows.length, 1);
  assert.deepEqual(rows.flat().map(j => j.id), jobs.map(j => j.id));
});
test('long escaped tails retain metadata, UTF-8 boundaries and order across batches', () => {
  const jobs = Array.from({length:42}, (_,i) => ({...pending(i, '🐈\\"\n'.repeat(50000)+`end ${i}`),
    file:`/tmp/job_${i}.log`, label:'界'.repeat(5000), exitCode:7}));
  const rows = batches(jobs);
  assert.ok(rows.length > 1);
  assert.deepEqual(rows.flat().map(j=>j.id), jobs.map(j=>j.id));
  for (const [i,row] of rows.flat().entries()) {
    assert.equal(row.outputFile, jobs[i].file);
    assert.equal(row.state, 'finished');
    assert.equal(row.exitCode, 7);
    assert.equal(row.truncated, true);
    assert.ok(row.output.endsWith(`end ${i}`));
    assert.doesNotMatch(row.output, /�|[\uD800-\uDFFF]/u);
  }
});
test('file diagnostics and process errors survive independently', () => {
  const [[a,b]] = batches([{...pending(1,''),reason:'start_error',error:'ENOENT'},
    {...pending(2,'partial'),reason:'timeout',signal:'SIGKILL',incomplete:true,fileError:'ENOSPC'}]);
  assert.equal(a.error, 'ENOENT');
  assert.equal(b.outputFileError, 'ENOSPC');
  assert.equal(b.outputIncomplete,true);
  assert.equal(b.signal, 'SIGKILL');
});
