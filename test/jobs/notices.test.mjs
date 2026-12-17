import { listing as jobRows } from "../shared/listing.mjs";
import test from "node:test";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { Writable } from "node:stream";
import assert from "node:assert/strict";
import '../../extensions/jobs.ts';
import { controller } from "../../src/jobs/controller.cjs";
import { outputFiles } from "../../src/jobs/files.cjs";
import { delivery } from "../../src/jobs/notices.cjs";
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
function fixture(t, showIdle) {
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
    () => items.filter((x) => x.wake === "pending"),
    (x) => (x.wake = "sent"),
    () => {},
    showIdle,
  );
  const add = () => {
    d.watch();
    const tail = Buffer.from("result " + items.length);
    items.push({
      id: `job_${items.length}`,
      state: "finished", wake: "pending", reason: "exit", exitCode: 0, signal: null,
      tail, bytes: tail.length, startedAt: 123, endedAt: 456,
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
  assert(f.items.every((x) => x.wake === "sent"));
  f.add();
  t.mock.timers.tick(1);
  assert.equal(f.sent.length, 2);
  f.d.reset();
  assert.equal(consume(f.sent[1]), undefined);
  assert.equal(f.items.at(-1).wake, "pending");
});
test("an idle TUI mirrors the confirmed exit once with the process duration, not delivery latency", t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const shown = [];
  const f = fixture(t, (content, ctx, duration) => shown.push({ content, ctx, duration }));
  f.add();
  t.mock.timers.tick(1000);
  const { message } = f.pi.emit("message_end", { message: { ...f.sent[0], role: "custom" } });
  const ctx = { mode: "tui", hasUI: true };
  assert.deepEqual(shown, []);
  f.pi.emit("context_with_system", { messages: [message] }, { ...ctx, signal: AbortSignal.abort() });
  assert.deepEqual(shown, []);
  assert.equal(f.items[0].wake, "pending");
  f.pi.emit("context_with_system", { messages: [message] }, ctx);
  f.pi.emit("context_with_system", { messages: [message] }, ctx);
  assert.deepEqual(shown, [{ content: message.content, ctx, duration: 333 }]);
  assert.equal(f.items[0].wake, "sent");
});

test("activation grace counts down only while idle; a stale token cannot consume a retry", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 100 });
  t.mock.method(performance, "now", () => Date.now());
  const f = fixture(t);
  f.add();
  const tick = ms => t.mock.timers.tick(ms);
  tick(1);
  assert.equal(f.sent.length, 1);
  tick(29000);
  assert.equal(f.items[0].deliveryError, undefined);
  f.setIdle(false);
  tick(1000);
  f.setIdle(true);
  tick(1000);
  tick(29000);
  assert.equal(f.items[0].deliveryError, undefined);
  tick(1000);
  assert.match(f.items[0].deliveryError, /Activation not confirmed/);
  assert.equal(f.items[0].wake, "pending");
  assert.equal(f.d.pending(), false);
  tick(60000);
  assert.equal(f.sent.length, 1);
  assert.equal(f.d.retry(), 1);
  tick(1);
  assert.equal(f.sent.length, 2);
  const commit = token => f.pi.emit("message_end", { message: { ...token, role: "custom" } });
  assert.equal(commit(f.sent[0]), undefined);
  const { message } = commit(f.sent[1]);
  f.pi.emit("context_with_system", { messages: [message] });
  assert.equal(f.items[0].wake, "sent");
  assert.equal(f.items[0].deliveryError, undefined);
});

test("failed activation holds output until retry without a wake loop", (t) => {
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
  f.items[0].wake = "off"; // Disabled during the idle wait.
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
test("pending exits steer the next turn once, in order, and disarm after delivery", (t) => {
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
  assert.deepEqual(entry.content.split("\n").slice(1).map(l => JSON.parse(l).id), ["job_0", "job_1"]);
  assert.equal(f.pi.emit("agent_before_settle", {outcome:"completed", entries:[]}), undefined);
  assert.equal(f.items[0].wake, "pending");
  f.pi.emit("turn_start", {});
  assert.equal(f.items[0].wake, "pending");
  f.pi.emit("context_with_system", { messages: [{ ...entry, role: "custom" }] });
  assert.ok(f.items.every(j => j.wake === "sent"));
  assert.equal(end(), undefined);
  f.pi.emit("agent_settled", {});
  f.setIdle(true);
  t.mock.timers.tick(1000);
  assert.deepEqual(f.sent, []);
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

test("retention keeps 128 completed jobs in addition to live and pending jobs and prunes their logs", async (t) => {
  const pi = hooks();
  const c = controller(pi);
  const ctx = {
    cwd: tmpdir(),
    sessionManager: { getSessionId: () => "s", getLeafId: () => "x" },
    isIdle: () => false,
    hasPendingMessages: () => false,
  };
  pi.emit("session_start", {}, ctx);
  t.after(() => pi.emit("session_shutdown", {}, ctx));
  async function finish(command = "true", wakeOnExit = false) {
    const { id } = await c.start({ command, wakeOnExit }, ctx);
    await c.inspectItem(id).done;
    return c.read({ id });
  }
  const live = await c.start({ command: "exec sleep 60" }, ctx);
  const a = await finish("printf first", true);
  const b = await finish("printf '%06000d' 1; printf second", true);
  const old = await finish("printf expiring");
  const kept = [];
  for (let i = 0; i < 128; i++) kept.push(await finish());
  assert.throws(() => c.read({ id: old.id }), /unknown or expired/);
  assert.equal(existsSync(old.outputFile), false);
  assert.equal(c.read(live).state, "running");
  assert.deepEqual(c.activity().items.map(x => x.id), [live.id, a.id, b.id]);
  assert.deepEqual(jobRows(await c.list({}, ctx)).map(x => x.id),
    [live, a, b, ...kept].map(x => x.id));
  for (const j of [a, b]) {
    assert.equal(c.read({ id: j.id }).wake, "pending");
    assert.equal(await readFile(j.outputFile, "utf8"), j.output);
  }
  assert.deepEqual(c.watch({ id: a.id, enabled: false }, ctx), { id: a.id, changed: true, wake: "off" });
  assert.equal(existsSync(a.outputFile), true); // Disabling the wake doesn't consume the result.
  const { entries: [entry] } = pi.emit("turn_end", { outcome: "completed", entries: [] }, ctx);
  const line = JSON.parse(entry.content.split("\n")[1]);
  assert.equal(line.id, b.id);
  assert.equal(line.truncated, true);
  assert.ok(line.output.endsWith("second"));
  assert.equal(line.outputFile, b.outputFile);
  assert.equal(existsSync(b.outputFile), true);
  pi.emit("context_with_system", { messages: [{ ...entry, role: "custom" }] }, ctx);
  // A fresh notice must not point at an already-expired log, even after 128 other exits.
  assert.equal(await readFile(line.outputFile, 'utf8'), b.output);
  assert.equal(c.read({ id: b.id }).endedAt, b.endedAt);
  assert.deepEqual(c.inspectAll().items.map(x => x.id), [live, a, b, ...kept.slice(2)].map(x => x.id));
  assert.ok(kept.slice(0, 2).every(j => !existsSync(j.outputFile)));
  assert.ok(kept.slice(2).every(j => existsSync(j.outputFile)));
  await pi.emit("session_tree", {}, ctx);
  assert.ok(kept.every(j => !existsSync(j.outputFile)));
  assert.deepEqual(c.inspectAll().items, []);
});
