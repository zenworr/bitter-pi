import test from "node:test";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { Writable } from "node:stream";
import assert from "node:assert/strict";
import '../../extensions/jobs.ts';
import { outputFiles } from "../../src/jobs/files.cjs";
import { run } from "../../src/jobs/run.cjs";

test("a job keeps running and finishing when its output file fails", async (t) => {
  // A real Writable that accepts the first chunk slowly (so the pipe is paused for backpressure), then fails
  // with ENOSPC like a full disk. Works on every platform, unlike /dev/full.
  let calls = 0;
  const f = outputFiles({
    open: () =>
      new Writable({
        highWaterMark: 1024,
        write(_chunk, _enc, cb) {
          if (++calls === 1) return setTimeout(cb, 50);
          cb(
            Object.assign(Error("ENOSPC: no space left on device, write"), {
              code: "ENOSPC",
            }),
          );
        },
      }),
  });
  t.after(() => f.clear());
  const j = {
    id: "job_enospc",
    tail: Buffer.alloc(0),
    bytes: 0,
    incomplete: false,
  };
  const out = f.stream(j);
  await new Promise((done) =>
    run(j, "head -c 10000000 /dev/zero", tmpdir(), 0, () => {}, done, out),
  );
  assert.equal(j.state, "finished");
  assert.equal(j.bytes, 10000000);
  assert.match(j.fileError ?? "", /ENOSPC/);
  assert.equal(
    j.file,
    undefined,
    "a failed file is not offered as the full output",
  );
});


test('500 later completions do not evict the oldest log, even after its notice is read', async t => {
  const { setup } = await import('./harness.mjs');
  const f = await setup(t);
  const first = await f.start('printf first', { notify: true });
  const { message } = await f.call('wait', { messageFrom: first });
  for (let group = 0; group < 20; group++) {
    const ids = await Promise.all(Array.from({ length: 25 }, () => f.start('true')));
    assert.equal((await f.call('wait', { completionOf: ids })).event, 'ready');
  }
  assert.equal((await f.rows()).length, 502);
  const file = message.completion.outputFile;
  assert.equal(await readFile(file, 'utf8'), 'first');
  assert.equal((await f.end(first)).output, 'first');
  await f.emit('session_shutdown');
  assert.equal(existsSync(file), false);
});
