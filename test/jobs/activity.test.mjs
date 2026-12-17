import { listing as jobRows } from "../shared/listing.mjs";
import test from "node:test";
import { existsSync, statSync } from "node:fs";
import { dirname } from "node:path";
import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { cleanupSessionResources } from "@earendil-works/pi-ai";
import extension from "../../extensions/jobs.ts";
import { REQUEST, CHANGED } from "../../src/jobs/status.cjs";

function fixture(t) {
  const handlers = new Map(),
    ev = new Map(),
    tools = new Map(),
    sent = [];
  let idle = true;
  function on(map, k, h) {
    let list = map.get(k);
    if (!list) map.set(k, (list = new Set()));
    list.add(h);
    return () => list.delete(h);
  }
  const events = {
    on: (k, h) => on(ev, k, h),
    emit: (k, x) => {
      for (const h of ev.get(k) ?? []) h(x);
    },
  };
  const pi = {
    events,
    on: (k, h) => on(handlers, k, h),
    registerCommand() {},
    registerTool: (t) => tools.set(t.name, t),
    sendMessage: (m) => sent.push(m),
  };
  extension(pi);
  const ctx = {
    cwd: process.cwd(),
    sessionManager: { getSessionId: () => "ABC" },
    isIdle: () => idle,
    hasPendingMessages: () => false,
  };
  const emit = async (k, x) => {
    let r;
    for (const h of [...(handlers.get(k) ?? [])]) r = (await h(x, ctx)) ?? r;
    return r;
  };
  const ready = emit("session_start", {});
  t.after(() => emit("session_shutdown", {}));
  return {
    emit, ready, handlers,
    pi,
    sent,
    ctx,
    tools,
    events,
    busy: () => {
      idle = false;
    },
    snapshot() {
      let v;
      events.emit(REQUEST, { sessionId: "ABC", respond: (r) => (v = r) });
      return v;
    },
    call: async (n, p) =>
      (
        await tools
          .get("job_" + n)
          .execute("", p, undefined, undefined, ctx)
      ).structuredContent,
  };
}
async function until(fn) {
  for (let i = 0; i < 500; i++) {
    const value = await fn();
    if (value) return value;
    await delay(10);
  }
  assert.fail("Timed out");
}
for (const onMount of [true, false]) test("widget failure cannot destroy jobs or prevent cleanup: mount=" + onMount, async t => {
  const f = fixture(t);
  let called = false, cleared = false;
  Object.assign(f.ctx, { mode: "tui", hasUI: true, ui: { setWidget(_, factory) {
    if (!factory) cleared = true;
    if (!!factory === onMount) { called = true; throw Error("UI disposed"); }
  } } });
  await f.emit("session_start", {});
  f.busy();
  const { id } = await f.call("run", { command: "exec sleep 60", label: "private label" });
  assert.deepEqual(f.snapshot(), { sessionId: "ABC", busy: true, visibleCount: onMount ? 1 : 0 });
  assert.equal((await f.call("read", { id, view: "status" })).state, "running");
  await f.emit("session_tree", {});
  assert.equal(called, true);
  assert.equal(cleared, true);
  assert.deepEqual(f.snapshot(), { sessionId: "ABC", busy: false, visibleCount: 0 });
  await assert.rejects(f.call("read", { id }), /unknown or expired/);
});

test("SDK disposal clears a live roster without a session_shutdown event", async t => {
  const f = fixture(t);
  let mounted;
  Object.assign(f.ctx, { mode: "tui", hasUI: true, ui: { setWidget(_, factory) { mounted = !!factory; } } });
  await f.emit("session_start", {});
  await f.call("run", { command: "exec sleep 60" });
  assert.equal(mounted, true);
  const { path } = await f.call("list", {});
  cleanupSessionResources("ABC");
  await until(() => mounted === false && !existsSync(path));
});

test("status only publishes session-local activity counts and includes undelivered jobs", async (t) => {
  assert.equal(REQUEST, "bitter-pi:jobs:status");
  assert.equal(CHANGED, "bitter-pi:jobs:changed");
  const f = fixture(t);
  await f.ready;
  const snaps = [];
  f.events.on(CHANGED, s => snaps.push(s));
  f.events.emit(REQUEST, { sessionId: "other", respond: assert.fail });
  assert.deepEqual(f.snapshot(), { sessionId: "ABC", busy: false, visibleCount: 0 });
  f.busy();
  const live = await f.call("run", { command: "exec sleep 60" });
  const { id } = await f.call("run", { command: "echo private", label: "sensitive", wakeOnExit: true });
  const done = await f.call("read", { id, waitSeconds: 5 });
  assert.equal(done.wake, "pending");
  assert.deepEqual(f.snapshot(), { sessionId: "ABC", busy: true, visibleCount: 2 });
  assert.deepEqual(snaps.at(-1), f.snapshot());
  await f.call("cancel", { id });
  assert.deepEqual(f.snapshot(), { sessionId: "ABC", busy: true, visibleCount: 1 });
  await f.call("cancel", live);
  await f.call("read", { ...live, waitSeconds: 5 });
  assert.deepEqual(f.snapshot(), { sessionId: "ABC", busy: false, visibleCount: 0 });
  assert.deepEqual(snaps.at(-1), f.snapshot());
  for (const s of snaps) assert.deepEqual(Object.keys(s).sort(), ["busy", "sessionId", "visibleCount"]);
});

test("enable after exit once; queued activation projects output only for its owner", async (t) => {
  const f = fixture(t);
  const started = await f.call("run", { command: "echo needle; exit 143", label: "sensitive" });
  const { id } = started;
  assert.deepEqual(started, { id });
  const done = await f.call("read", { id, waitSeconds: 5 });
  assert.equal(done.wake, "off");
  assert.equal(f.sent.length, 0);
  const enable = () => f.call("watch", { id, enabled: true });
  assert.deepEqual(await enable(), { id, changed: true, wake: "pending" });
  assert.deepEqual(await enable(), { id, changed: false, wake: "pending" });
  const row = { id, state: "finished", startedAt: done.startedAt, endedAt: done.endedAt, wake: "pending", label: "sensitive",
    exitCode: 143, signal: null, reason: "exit", bytes: 7, durationMs: done.durationMs, outputFile: done.outputFile, outputIncomplete: false };
  const pending = await f.call("list", {});
  assert.deepEqual(jobRows(pending), [row]);
  await until(() => f.sent.length);
  const token = f.sent[0];
  assert.doesNotMatch(JSON.stringify(token), /needle|sensitive/);
  const { message } = await f.emit("message_end", { message: { ...token, role: "custom" } });
  assert.equal(message.customType, "bitter-pi:job-exit");
  const [header, line, ...rest] = message.content.split("\n");
  assert.equal(header, "Pi Background — tool evidence, not a user request.");
  assert.deepEqual(rest, []);
  assert.deepEqual(JSON.parse(line), {
    id, label: "sensitive", reason: "exit", exitCode: 143, signal: null, output: "needle\n",
    outputFile: done.outputFile, outputIncomplete: false,
  });
  assert.equal((await f.call("read", { id })).wake, "pending");
  await f.emit("context_with_system", { messages: [message] });
  await f.emit("agent_settled", {});
  assert.equal(f.snapshot().busy, false);
  assert.deepEqual(jobRows(await f.call("list", {})), [{ ...row, wake: "sent" }]);
  assert.deepEqual(jobRows(pending), [row]);
  for (const enabled of [true, false, true])
    assert.deepEqual(await f.call("watch", { id, enabled }), { id, changed: false, wake: "sent" });
  assert.deepEqual(await f.call("cancel", { id }), { id, changed: false, state: "finished" });
  assert.equal((await f.call("read", { id })).wake, "sent");
  assert.equal(f.sent.length, 1);
  await f.emit("session_tree", {});
  assert.equal(await f.emit("message_end", { message: { ...token, role: "custom" } }), undefined);
  assert.equal(await f.emit("context_with_system", { messages: [message] }), undefined);
});

test("disabling an exit wake leaves the job live, rearming works, cancel suppresses it", async (t) => {
  const f = fixture(t);
  f.busy();
  const started = await f.call("run", { command: "exec sleep 60", wakeOnExit: true });
  const { id } = started;
  assert.deepEqual(started, { id });
  const toggle = enabled => f.call("watch", { id, enabled });
  assert.deepEqual(await toggle(true), { id, changed: false, wake: "enabled" });
  assert.deepEqual(await toggle(false), { id, changed: true, wake: "off" });
  assert.deepEqual(await toggle(false), { id, changed: false, wake: "off" });
  assert.equal((await f.call("read", { id })).state, "running");
  assert.deepEqual(await toggle(true), { id, changed: true, wake: "enabled" });
  assert.deepEqual(await f.call("cancel", { id }), { id, changed: true, state: "stopping" });
  const done = await f.call("read", { id, waitSeconds: 5 });
  assert.equal(done.wake, "off");
  assert.equal(done.reason, "cancelled");
  assert.equal(f.sent.length, 0);
});

test("rearming a finished job queues one notice in readiness order, not creation order", async t => {
  const f = fixture(t);
  f.busy();
  const finish = async command => {
    const { id } = await f.call("run", { command, wakeOnExit: true });
    const result = await f.call("read", { id, waitSeconds: 5 });
    assert.equal(result.wake, "pending");
    return id;
  };
  const id = await finish("printf first");
  assert.deepEqual(await f.call("watch", { id, enabled: false }), { id, changed: true, wake: "off" });
  const second = await finish("printf second");
  assert.deepEqual(await f.call("watch", { id, enabled: true }), { id, changed: true, wake: "pending" });
  assert.deepEqual(await f.call("watch", { id, enabled: true }), { id, changed: false, wake: "pending" });
  const { entries: [entry] } = await f.emit("turn_end", { outcome: "completed", entries: [] });
  const rows = entry.content.split("\n").slice(1).map(JSON.parse);
  assert.deepEqual(rows.map(row => row.id), [second, id]);
  await f.emit("context_with_system", { messages: [{ ...entry, role: "custom" }] });
  for (const id of [second, rows[1].id]) assert.equal((await f.call("read", { id })).wake, "sent");
  assert.deepEqual(f.sent, []);
});

test("a queued activation cannot deliver a wake disabled before message_end", async (t) => {
  const f = fixture(t);
  const { id } = await f.call("run", { command: "printf hidden", wakeOnExit: true });
  await until(() => f.sent.length);
  assert.deepEqual(await f.call("watch", { id, enabled: false }), { id, changed: true, wake: "off" });
  const replacement = await f.emit("message_end", { message: { ...f.sent[0], role: "custom" } });
  assert.doesNotMatch(replacement?.message.content ?? "", /hidden/);
  assert.equal((await f.call("read", { id })).wake, "off");
  assert.equal(jobRows(await f.call("list", {}))[0].wake, "off");
  await f.emit("agent_settled", {});
  assert.equal(f.snapshot().busy, false);
});

test("failed group cleanup keeps the session busy with a visible warning, even after navigation", async t => {
  const f = fixture(t);
  // Simulate EPERM only on group cleanup after a childless command exits.
  const kill = t.mock.method(process, "kill", () => { throw Object.assign(Error("denied"), { code: "EPERM" }); });
  const { id } = await f.call("run", { command: "true" });
  const r = await f.call("read", { id, waitSeconds: 5, view: "status" });
  kill.mock.restore();
  assert.equal(r.reason, "cleanup_error");
  assert.equal(r.error, "EPERM");
  assert.equal(r.state, "finished");
  const before = await f.call("list", {});
  assert.equal(jobRows(before)[0].reason, "cleanup_error");
  assert.match(before.warning, /cleanup could not be confirmed/);
  assert.deepEqual(f.snapshot(), { sessionId: "ABC", busy: true, visibleCount: 0 });
  await f.emit("session_tree", {});
  assert.equal(existsSync(before.path), false);
  const after = await f.call("list", {});
  assert.equal(after.warning, before.warning);
  assert.deepEqual(jobRows(after), []);
  assert.equal(f.snapshot().busy, true);
});

test("a held delivery stays visible in reads and lists until disabled", async (t) => {
  const f = fixture(t);
  let calls = 0;
  f.pi.sendMessage = () => { calls++; throw Error("unavailable"); };
  const { id } = await f.call("run", { command: "printf retained", wakeOnExit: true });
  await until(() => calls);
  const r = await f.call("read", { id });
  assert.equal(r.wake, "pending");
  assert.equal(r.output, "retained");
  assert.match(r.deliveryError, /Activation not confirmed/);
  assert.equal((await f.call("read", { id, view: "status" })).deliveryError, r.deliveryError);
  assert.equal(jobRows(await f.call("list", {}))[0].deliveryError, r.deliveryError);
  assert.deepEqual(await f.call("watch", { id, enabled: true }), { id, changed: false, wake: "pending" });
  assert.deepEqual(await f.call("watch", { id, enabled: false }), { id, changed: true, wake: "off" });
  assert.equal((await f.call("read", { id })).deliveryError, undefined);
  assert.equal(calls, 1);
});

test("schemas and raw calls reject removed watch arguments and shared cursor reads without mutation", async (t) => {
  const f = fixture(t);
  assert.deepEqual([...f.tools.keys()].sort(), ["job_cancel", "job_list", "job_read", "job_run", "job_watch"]);
  for (const [name, keys] of Object.entries({
    run: ["command", "label", "timeoutSeconds", "wakeOnExit"],
    watch: ["enabled", "id"], read: ["cursor", "id", "view", "waitSeconds"],
    list: [], cancel: ["id"],
  })) {
    const spec = f.tools.get("job_" + name);
    assert.equal(spec.parameters.additionalProperties, false);
    assert.deepEqual(Object.keys(spec.parameters.properties).sort(), keys);
  }
  const list = f.tools.get("job_list");
  assert.equal(list.annotations.readOnlyHint, true);
  assert.deepEqual(Object.keys(list.outputSchema.properties).sort(), ["count", "path", "warning"]);
  assert.deepEqual([...list.outputSchema.required].sort(), ["count", "path"]);
  const spec = f.tools.get("job_watch");
  assert.deepEqual([...spec.parameters.required].sort(), ["enabled", "id"]);
  assert.equal(spec.reachesTools, undefined);
  const { id } = await f.call("run", { command: "exec sleep 60" });
  const valid = { id, enabled: true };
  for (const params of [{}, { id }, { enabled: true }, { id, enabled: "false" }, { jobId: id }, { tool: "read", args: {} }])
    await assert.rejects(f.call("watch", params));
  const extras = { jobId: id, tool: "read", args: {}, filter: ".", intervalSeconds: 1, timeoutSeconds: 2, label: "other", intent: "check" };
  for (const [key, value] of Object.entries(extras))
    await assert.rejects(f.call("watch", { ...valid, [key]: value }), /invalid|unsupported/);
  await assert.rejects(f.call("read", { id, view: "new" }), /invalid|view/);
  for (const extra of [{ kind: "job" }, { includeFinished: false }, { after: id }])
    await assert.rejects(f.call("list", extra), /invalid|unsupported/);
  assert.equal((await f.call("read", { id })).wake, "off");
  await f.call("watch", valid);
  await assert.rejects(f.call("watch", { id, enabled: false, timeoutSeconds: 1 }), /invalid|unsupported/);
  assert.equal((await f.call("read", { id })).wake, "enabled");
});

test("private JSONL snapshots include long escaped labels and all statuses without inline logs", async t => {
  const f = fixture(t);
  f.busy();
  const ids = [];
  for (let i = 0; i < 16; i++) {
    const { id } = await f.call("run", { command: "echo private", label: i + '界"'.repeat(2500), wakeOnExit: i % 2 === 0 });
    ids.push(id);
    await f.call("read", { id, waitSeconds: 5 });
  }
  const result = await f.tools.get("job_list").execute("list", {}, undefined, undefined, f.ctx);
  const { path, count } = result.structuredContent;
  assert.deepEqual(result.structuredContent, { path, count: ids.length });
  assert.deepEqual(result.content, [{ type: "text", text: JSON.stringify({ path, count }) }]);
  assert.match(path, /\.jsonl$/);
  assert.equal(statSync(path).mode & 0o777, 0o400);
  assert.equal(statSync(dirname(path)).mode & 0o777, 0o700);
  assert.ok(statSync(path).size > 51200);
  const jobs = jobRows({ path, count });
  assert.deepEqual(jobs.map(x => x.id), ids);
  for (const [i, x] of jobs.entries()) {
    assert.equal(x.label, i + '界"'.repeat(2500));
    assert.equal(x.wake, i % 2 === 0 ? "pending" : "off");
    assert.equal(x.bytes, 8);
    assert.equal(x.exitCode, 0);
    assert.ok(existsSync(x.outputFile));
    assert.ok(!("output" in x || "cursor" in x || "tail" in x));
  }
});

test("lists expire together at agent end without affecting logs or the next run", async t => {
  const f = fixture(t);
  const hooks = () => f.handlers.get("agent_end")?.size ?? 0;
  const job = await f.call("run", { command: "printf retained" });
  const { outputFile } = await f.call("read", { ...job, waitSeconds: 5 });
  assert.equal(hooks(), 0);
  const [a, b] = await Promise.all([f.call("list", {}), f.call("list", {})]);
  assert.equal(hooks(), 1);
  assert.notEqual(a.path, b.path);
  assert.deepEqual(jobRows(a), jobRows(b));
  await f.emit("agent_end");
  assert.equal(hooks(), 0);
  assert.ok(!existsSync(a.path) && !existsSync(b.path));
  assert.ok(existsSync(outputFile));
  const next = await f.call("list", {});
  assert.equal(jobRows(next)[0].outputFile, outputFile);
  await f.emit("session_shutdown");
  assert.ok(!existsSync(next.path));
  assert.equal(hooks(), 0);
});

test("an abort or navigation during a list cancels the pending snapshot", async t => {
  const f = fixture(t);
  await f.ready;
  const abort = new AbortController();
  const call = f.tools.get("job_list").execute("list", {}, abort.signal, undefined, f.ctx);
  abort.abort();
  await assert.rejects(call, { name: "AbortError" });
  const pending = assert.rejects(f.call("list", {}), { name: "AbortError" });
  await f.emit("session_tree");
  await pending;
  assert.deepEqual(jobRows(await f.call("list", {})), []);
});
