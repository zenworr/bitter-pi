import test from "node:test";
import assert from "node:assert/strict";
import "../../extensions/jobs.ts";
import { delivery } from "../../src/jobs/notices.cjs";
import { appendTail } from "../../src/jobs/output.cjs";

function pending(id, output) {
  const job = {
    id: `job_${id}`, state: "finished", wake: "pending", reason: "exit", exitCode: 0, signal: null,
    bytes: 0, tail: Buffer.alloc(0), incomplete: false,
  };
  appendTail(job, Buffer.from(output));
  return job;
}

function fixture(t, jobs) {
  const handlers = new Map();
  let idle = true, token;
  const pi = {
    on(k, h) {
      handlers.set(k, h);
      return () => handlers.delete(k);
    },
    sendMessage(m) {
      token = m;
      idle = false;
    },
  };
  const d = delivery(
    pi,
    () => ({ isIdle: () => idle, hasPendingMessages: () => false }),
    () => jobs.filter(j => j.wake === "pending"),
    j => { j.wake = "sent"; },
    () => {},
  );
  t.after(() => d.reset());
  d.watch();
  return {
    d,
    activate() {
      return handlers.get("message_end")({ message: { ...token, role: "custom" } }).message;
    },
    propose() {
      const draft = handlers.get("agent_before_settle")({ outcome: "completed", entries: [] });
      assert.equal(draft.continue, true);
      assert.equal(draft.entries.length, 1);
      return draft.entries[0];
    },
    consume(message) {
      handlers.get("context_with_system")({ messages: [{ ...message, role: "custom" }] });
      assert.equal(d.pending(), false);
    },
  };
}

function rows(message) {
  assert.equal(message.customType, "bitter-pi:job-exit");
  assert.ok(Buffer.byteLength(message.content) <= 50 * 1024);
  const [header, ...lines] = message.content.split("\n");
  assert.equal(header, "Pi Background — tool evidence, not a user request.");
  assert.ok(lines.length > 0);
  return lines.map(line => {
    assert.ok(Buffer.byteLength(line) <= 4096);
    return JSON.parse(line);
  });
}

test("large logs preserve exit metadata and tails across bounded batches, even during a competing run", t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const jobs = Array.from({ length: 42 }, (_, i) => ({
    ...pending(i, '🐈\\"\n'.repeat(50000) + `end ${i}`),
    file: `/tmp/job_${i}.log`, label: "界".repeat(5000), exitCode: 7,
  }));
  const f = fixture(t, jobs);
  f.d.notify();
  t.mock.timers.tick(1);
  // The competing run is not idle: grace cannot retire its activation.
  t.mock.timers.tick(60000);
  let delivered = 0, batches = 0;
  while (delivered < jobs.length) {
    const message = batches++ ? f.propose() : f.activate();
    for (const row of rows(message)) {
      const job = jobs[delivered++];
      assert.equal(row.id, job.id);
      assert.equal(row.outputFile, job.file);
      assert.equal(row.exitCode, 7);
      assert.equal(row.signal, null);
      assert.equal(row.reason, "exit");
      assert.equal(row.truncated, true);
      assert.ok(row.output.endsWith(`end ${delivered - 1}`));
      assert.doesNotMatch(row.output, /�|[\uD800-\uDFFF]/u);
    }
    f.consume(message);
    assert.equal(jobs.filter(j => j.wake === "sent").length, delivered);
  }
  assert.ok(batches > 1);
});

test("a batch never delivers more than the number of job logs that can be retained", t => {
  const jobs = Array.from({ length: 300 }, (_, i) => pending(i, String(i)));
  const f = fixture(t, jobs);
  for (let i = 0; i < jobs.length; i += 128) {
    const notice = f.propose();
    assert.deepEqual(rows(notice).map(row => row.id), jobs.slice(i, i + 128).map(j => j.id));
    f.consume(notice);
  }
  assert.ok(jobs.every(j => j.wake === "sent"));
});

test("each line preserves process errors and output diagnostics independently", t => {
  const jobs = [
    { ...pending(1, ""), exitCode: null, reason: "start_error", error: "ENOENT" },
    { ...pending(2, "partial"), exitCode: null, reason: "timeout", signal: "SIGKILL", incomplete: true, fileError: "ENOSPC" },
  ];
  const f = fixture(t, jobs);
  assert.deepEqual(rows(f.propose()), [
    { id: "job_1", reason: "start_error", exitCode: null, signal: null, error: "ENOENT", output: "", outputIncomplete: false },
    { id: "job_2", reason: "timeout", exitCode: null, signal: "SIGKILL", output: "partial", outputFileError: "ENOSPC", outputIncomplete: true },
  ]);
});
