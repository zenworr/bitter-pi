import test from "node:test";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { Writable } from "node:stream";
import assert from "node:assert/strict";
import { setTimeout as sleep } from "node:timers/promises";
import '../../extensions/jobs.ts';
import { controller } from "../../src/jobs/controller.cjs";
import { outputFiles } from "../../src/jobs/files.cjs";
import { delivery } from "../../src/jobs/notices.cjs";
import { headOf } from "../../src/jobs/output.cjs";
import { run } from "../../src/jobs/run.cjs";

function hooks() {
  const handlers = {};
  return {
    events: { on() {}, emit() {} },
    on(k, f) {
      (handlers[k] ??= new Set()).add(f);
      return () => handlers[k].delete(f);
    },
    emit(k, e, ctx) {
      let out;
      for (const f of [...(handlers[k] ?? [])]) out = f(e, ctx) ?? out;
      return out;
    },
  };
}
function fixture(t) {
  const pi = hooks(),
    items = [],
    sent = [];
  let idle = true,
    draft = "";
  const ctx = {
    isIdle: () => idle,
    hasPendingMessages: () => false,
    ui: { getEditorText: () => draft, notify() {} },
    sessionManager: { getLeafId: () => null },
  };
  pi.sendMessage = (m, options) => {
    assert.deepEqual(options, { triggerTurn: true, deliverAs: "steer" });
    sent.push(m);
  };
  const d = delivery(
    pi,
    () => ctx,
    () => items.filter((x) => !x.sent),
    (x) => (x.sent = true),
    () => {},
  );
  const add = () => {
    d.watch();
    items.push({
      id: `w_${items.length}`,
      state: "ready",
      source: "mock",
      outcome: "match",
      evidence: "evidence",
    });
    d.notify();
  };
  t.after(() => d.reset());
  return {
    pi,
    d,
    add,
    sent,
    items,
    setIdle: (v) => (idle = v),
    setDraft: (v) => (draft = v),
  };
}
test("idle results wake once in a batch and reset invalidates a queued activation", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const f = fixture(t);
  for (let n = 0; n < 13; n++) f.add();
  t.mock.timers.tick(1);
  assert.equal(f.sent.length, 1);
  const consume = (message) => {
    const result = f.pi.emit("message_end", { message: { ...message, role: "custom" } });
    if (result) f.pi.emit("context_with_system", { messages: [result.message] });
    return result;
  };
  assert.equal(consume(f.sent[0]).message.content.split("\n").length, 14);
  assert(f.items.every((x) => x.sent));
  f.add();
  t.mock.timers.tick(1);
  assert.equal(f.sent.length, 2);
  f.d.reset();
  assert.equal(consume(f.sent[1]), undefined);
  assert(!f.items.at(-1).sent);
});
test("failed activation holds evidence until retry without a wake loop", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const f = fixture(t);
  const send = f.pi.sendMessage;
  f.pi.sendMessage = () => {
    throw Error("unavailable");
  };
  f.add();
  t.mock.timers.tick(1);
  assert.match(f.items[0].deliveryError, /Activation not confirmed/);
  f.pi.sendMessage = send;
  f.d.notify();
  t.mock.timers.tick(1000);
  assert.equal(f.sent.length, 0);
  assert.equal(f.d.retry(), 1);
  t.mock.timers.tick(1);
  assert.equal(f.items[0].deliveryError, undefined);
  assert.equal(f.sent.length, 1);
});
test("idle rechecks respect drafts, cancellation and reset", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const f = fixture(t);
  const tick = () => t.mock.timers.tick(1000);
  f.setIdle(false);
  f.add();
  tick();
  f.setDraft("draft");
  f.setIdle(true);
  tick();
  assert.equal(f.sent.length, 0);
  f.items.length = 0; // Cancelled during the idle wait.
  f.setDraft("");
  tick();
  assert.equal(f.sent.length, 0);
  f.setIdle(false);
  f.add();
  tick();
  f.d.reset();
  f.setIdle(true);
  tick();
  assert.equal(f.sent.length, 0);
});
test("input preflight and draft take priority; busy result uses a single continuation", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const f = fixture(t);
  f.setDraft("draft");
  f.add();
  t.mock.timers.tick(1);
  assert.equal(f.sent.length, 0);
  f.pi.emit("input", {});
  f.setDraft("");
  t.mock.timers.tick(1000);
  assert.equal(f.sent.length, 0);
  f.setIdle(false);
  f.pi.emit("agent_start", {});
  assert.equal(
    f.pi.emit("agent_before_settle", { outcome: "aborted", entries: [] }),
    undefined,
  );
  const r = f.pi.emit("agent_before_settle", {
    outcome: "completed",
    entries: [],
  });
  assert(r.continue);
  assert.equal(r.entries.length, 1);
  assert.equal(f.sent.length, 0);
});
test("ready evidence steers the next turn once, in order, and disarms after delivery", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const f = fixture(t);
  f.setIdle(false);
  f.pi.emit("agent_start", {});
  const prior = { type: "custom", customType: "other-extension", data: 4 };
  const end = (outcome = "completed") => f.pi.emit("turn_end", { outcome, entries: [prior] });
  assert.equal(end(), undefined);
  f.add(); f.add();
  assert.equal(end("aborted"), undefined);
  assert.equal(end("error"), undefined);
  const proposed = end();
  assert.equal(proposed.continue, true);
  assert.equal(proposed.entries.length, 2);
  assert.equal(proposed.entries[0], prior);
  const entry = proposed.entries[1];
  assert.deepEqual(entry.content.split("\n").slice(1).map(l => JSON.parse(l).id), ["w_0", "w_1"]);
  assert.equal(f.pi.emit("agent_before_settle", {outcome:"completed", entries:[]}), undefined);
  assert.equal(f.items[0].sent, undefined);
  f.pi.emit("turn_start", {});
  assert.equal(f.items[0].sent, undefined);
  f.pi.emit("context_with_system", { messages: [{ ...entry, role: "custom" }] });
  assert.ok(f.items.every(w => w.sent));
  assert.equal(end(), undefined);
  f.pi.emit("agent_settled", {});
  f.setIdle(true);
  t.mock.timers.tick(1000);
  assert.deepEqual(f.sent, []);
});
test("line-truncated evidence gets a file even below the byte limit", async (t) => {
  // 3,000 short lines: under 50 KB but over 2,000 lines, so it must spill to a file too.
  const text = Array.from({ length: 3000 }, (_, i) => `line ${i}`).join("\n");
  assert.equal(headOf(text).truncated, true);
  const f = outputFiles();
  t.after(() => f.clear());
  const x = { id: "watch_test" };
  await f.save(x, text);
  assert.equal(await readFile(x.file, "utf8"), text);
});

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

test("pruning never removes an output file a remaining watch still names", async (t) => {
  const pi = hooks();
  const c = controller(pi);
  const ctx = {
    cwd: tmpdir(),
    sessionManager: { getSessionId: () => "s", getLeafId: () => "x" },
    isIdle: () => false,
    hasPendingMessages: () => false,
    tools: [],
  };
  pi.emit("session_start", {}, ctx);
  t.after(() => pi.emit("session_shutdown", {}, ctx));
  const tick = () => sleep(2);
  const job = await c.start({ command: "sleep 0.2; echo the-output" }, ctx);
  const w1 = await c.watch({ jobId: job.id }, ctx);
  c.cancel({ id: w1.id });
  const w2 = await c.watch({ jobId: job.id }, ctx);
  while (c.read({ id: job.id }).state !== "finished") await tick();
  const file = c.read({ id: job.id }).outputFile;
  for (let i = 0; i < 130; i++) {
    const j = await c.start({ command: "true" }, ctx);
    while (c.read({ id: j.id }).state !== "finished") await tick();
  }
  // Push the cancelled watch out: many cancelled watches on throwaway jobs.
  for (let i = 0; i < 1030; i++) {
    const j = await c.start({ command: "true" }, ctx);
    c.cancel({ id: (await c.watch({ jobId: j.id }, ctx)).id });
  }
  assert.throws(() => c.read({ id: job.id }), /unknown or expired/);
  assert.throws(() => c.read({ id: w1.id }), /unknown or expired/);
  assert.equal(c.read({ id: w2.id }).noticeState, "ready");
  assert.ok(existsSync(file));
});
