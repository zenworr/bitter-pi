import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { controller } from "../src/controller.ts";
import { delivery } from "../src/notices.ts";
import { evaluate, resolveSelection } from "../src/manager.ts";
const wait = async (f) => {
  const end = Date.now() + 6000;
  while (!f()) {
    assert(Date.now() < end, "timed out");
    await sleep(5);
  }
};
const model = { provider: "fixture", id: "small", reasoning: true };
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
  pi.sendMessage = (m) => sent.push(m);
  const d = delivery(
    pi,
    () => ctx,
    () => items.filter((x) => !x.sent),
    (x) => (x.sent = true),
    () => {},
  );
  const add = () => {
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
  const consume = (message) =>
    f.pi.emit("before_agent_start", { messageType: "custom", message });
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
test("managed probes use no model on unchanged polls, then investigate once; no fallback or parent transcript", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "bg-cfg"));
  const old = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  t.after(async () => {
    if (old === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = old;
    await rm(dir, { recursive: true, force: true });
  });
  let state = "pending",
    checks = 0,
    requests = 0,
    usage = 0;
  const pi = hooks();
  pi.appendUsage = () => usage++;
  const c = controller(pi);
  const ctx = {
    cwd: dir,
    sessionManager: { getSessionId: () => "fixture" },
    isIdle: () => false,
    tools: [{ name: "read_status" }],
    executeTool: async () => {
      // A compound reader must not accidentally spawn new watches from inside a manager probe.
      await assert.rejects(c.watch({ intent: "recursive" }, ctx), /recursive/);
      checks++;
      return { result: { structuredContent: { state } } };
    },
    modelRegistry: {
      find: (p, m) => (p === "fixture" && m === "small" ? model : undefined),
      streamSimple: (m, context, opt) => {
        requests++;
        assert.equal(opt.reasoning, "high");
        assert.equal(m, model);
        assert(!JSON.stringify(context).includes("PRIVATE_PARENT_TRANSCRIPT"));
        const answer =
          requests === 1
            ? {
                action: "rearm",
                tool: "read_status",
                args: {},
                filter: 'select(.state!="pending")',
                note: "await transition",
              }
            : { action: "wake", note: "needs intervention" };
        return {
          result: async () => ({
            provider: m.provider,
            model: m.id,
            usage: {},
            stopReason: "stop",
            content: [{ type: "text", text: JSON.stringify(answer) }],
          }),
        };
      },
    },
  };
  pi.emit("session_start", {}, ctx);
  t.after(() => pi.emit("session_shutdown", {}, ctx));
  await assert.rejects(
    c.watch({ intent: "monitor status" }, ctx),
    /no background manager model is selected.*Ask the user.*\{jobId\}/,
  );
  await writeFile(join(dir, "background-manager.json"), "not JSON");
  await assert.rejects(
    c.watch({ intent: "monitor status" }, ctx),
    /background-manager\.json:/,
  );
  assert.equal(requests, 0);
  await writeFile(
    join(dir, "background-manager.json"),
    JSON.stringify({ provider: "fixture", model: "small", effort: "high" }),
  );
  const w = await c.watch(
    { intent: "Inspect only. Wake for code regression.", intervalSeconds: 1 },
    ctx,
  );
  await wait(() => checks >= 2);
  assert.equal(requests, 1);
  state = "failed";
  await wait(() => c.read(w).state === "ready");
  assert.equal(requests, 2);
  assert.equal(usage, 2);
  assert.equal(c.read(w).outcome, "escalated");
  const j = await c.start({ command: "exit 0" }, ctx);
  await wait(() => c.read(j).state === "finished");
  const linked = await c.watch(
    { intent: "Evaluate this exit", jobId: j.id },
    ctx,
  );
  await wait(() => c.read(linked).state === "ready");
  assert.equal(requests, 3);
  assert.equal(checks, 3);
  ctx.modelRegistry.streamSimple = () => ({
    result: async () => {
      requests++;
      return {
        stopReason: "stop",
        content: [
          {
            type: "text",
            text: JSON.stringify({
              action: "rearm",
              tool: "read_status",
              args: {},
              filter: ".state",
              observedNonMatch: true, // A model cannot assert its own baseline.
              note: "check",
            }),
          },
        ],
      };
    },
  });
  const overbroad = await c.watch(
    { intent: "follow changes", intervalSeconds: 1 },
    ctx,
  );
  await wait(() => checks >= 7);
  assert.equal(requests, 5, "initial decision and first match only");
  c.cancel(overbroad);
  const reader = { tool: "read_status", args: {} };
  const steps = [
    { action: "inspect", ...reader },
    { action: "rearm", ...reader, note: "open" },
    { action: "wake", note: "changed to null" },
  ];
  let samples = 0;
  ctx.executeTool = async () => ({
    result: { structuredContent: ++samples < 3 ? "open" : null },
  });
  ctx.modelRegistry.streamSimple = () => ({
    result: async () => ({
      stopReason: "stop",
      content: [{ type: "text", text: JSON.stringify(steps.shift()) }],
    }),
  });
  const change = await c.watch(
    { intent: "follow changes", intervalSeconds: 1 },
    ctx,
  );
  await wait(() => c.read(change).state === "ready");
  assert.equal(c.read(change).outcome, "escalated");
  assert.equal(JSON.parse(c.read(change).evidence).observation, "null");
  assert.equal(samples, 3);
  assert.equal(steps.length, 0);
  ctx.modelRegistry.streamSimple = () => ({
    result: async () => ({ stopReason: "error", content: [] }),
  });
  const blocked = await c.watch({ intent: "monitor status" }, ctx);
  await wait(() => c.read(blocked).state === "ready");
  assert.equal(c.read(blocked).outcome, "blocked");
  let release,
    started = false,
    aborted = false;
  ctx.modelRegistry.streamSimple = (_m, _c, { signal }) => ({
    result: () =>
      new Promise((r) => {
        release = r;
        started = true;
        signal.addEventListener("abort", () => (aborted = true));
      }),
  });
  const cancel = await c.watch({ intent: "cancel test" }, ctx);
  await wait(() => started);
  c.cancel(cancel);
  assert(aborted);
  release({ stopReason: "stop", content: [] });
  await wait(() => c.snapshot().counts.inFlightSamples === 0);
  assert.equal(c.read(cancel).state, "cancelled");
  assert.throws(() =>
    resolveSelection(ctx.modelRegistry, {
      provider: "fixture",
      model: "small",
      effort: "bogus",
    }),
  );
});
test("a verified running retry between identical failure polls permits a new evaluation", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "bg-retry"));
  const old = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  t.after(async () => {
    if (old === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = old;
    await rm(dir, { recursive: true, force: true });
  });
  await writeFile(
    join(dir, "background-manager.json"),
    JSON.stringify({ provider: "fixture", model: "small", effort: "high" }),
  );
  const pi = hooks(),
    c = controller(pi),
    reader = { tool: "status", args: {} },
    rearm = {
      action: "rearm",
      ...reader,
      filter: 'select(.state == "failed")',
      note: "wait for failure",
    },
    decisions = [
      rearm,
      { action: "inspect", ...reader },
      rearm,
      { action: "wake", note: "retry failed" },
    ];
  let requests = 0,
    reads = 0;
  const ctx = {
    sessionManager: { getSessionId: () => "retry" },
    isIdle: () => false,
    tools: [{ name: "status" }],
    executeTool: async () => ({
      result: {
        structuredContent: { state: ++reads === 2 ? "running" : "failed" },
      },
    }),
    modelRegistry: {
      find: () => model,
      streamSimple: () => ({
        result: async () => ({
          stopReason: "stop",
          content: [
            { type: "text", text: JSON.stringify(decisions[requests++]) },
          ],
        }),
      }),
    },
  };
  pi.emit("session_start", {}, ctx);
  t.after(() => pi.emit("session_shutdown", {}, ctx));
  const watch = await c.watch(
    { intent: "Monitor retries", intervalSeconds: 1 },
    ctx,
  );
  await wait(() => c.read(watch).state === "ready" || reads > 3);
  assert.equal(c.read(watch).outcome, "escalated");
  const result = JSON.parse(c.read(watch).evidence);
  assert.equal(result.note, "retry failed");
  assert.deepEqual(JSON.parse(result.observation), { state: "failed" });
  assert.equal(requests, 4);
  assert.equal(reads, 3);
});
test("manager cannot dispatch background controls through Code Mode", async () => {
  let calls = 0,
    steps = 0;
  const c = {
    tools: [{ name: "codemode" }],
    executeTool: async () => {
      calls++;
    },
    modelRegistry: {
      streamSimple: () => ({
        result: async () => ({
          stopReason: "stop",
          content: [
            {
              type: "text",
              text: JSON.stringify(
                ++steps === 1
                  ? {
                      action: "inspect",
                      tool: "codemode",
                      args: {
                        code: 'return await tools.background_watch({intent:"again"})',
                      },
                    }
                  : { action: "blocked", note: "unavailable" },
              ),
            },
          ],
        }),
      }),
    },
  };
  const result = await evaluate({
    c,
    selected: { model, effort: "high" },
    intent: "Inspect",
    signal: new AbortController().signal,
  });
  assert.equal(result.action, "blocked");
  assert.equal(calls, 0);
});

test("an unsent wake keeps its job's output file; line-truncated evidence gets a file", async (t) => {
  const { outputFiles } = await import("../src/files.ts");
  const { headOf } = await import("../src/output.ts");
  // 3,000 short lines: under 50 KB but over 2,000 lines, so it must spill to a file too.
  const text = Array.from({ length: 3000 }, (_, i) => `line ${i}`).join("\n");
  assert.equal(headOf(text).truncated, true);
  const f = outputFiles();
  t.after(() => f.clear());
  const x = { id: "watch_test" };
  await f.save(x, text);
  const { readFile } = await import("node:fs/promises");
  assert.equal(await readFile(x.file, "utf8"), text);
});

test("a job keeps running and finishing when its output file fails", async (t) => {
  const { outputFiles } = await import("../src/files.ts");
  const { run } = await import("../src/run.ts");
  const { Writable } = await import("node:stream");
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
    run(j, "head -c 10000000 /dev/zero", "/tmp", 0, () => {}, done, out),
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
  const { existsSync } = await import("node:fs");
  const pi = hooks();
  const c = controller(pi);
  const ctx = {
    cwd: "/tmp",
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
