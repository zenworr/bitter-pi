import test from "node:test";
import { readFile, stat } from "node:fs/promises";
import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import extension from "../../extensions/jobs.ts";
import { changed } from "../../src/jobs/sample.cjs";
import { REQUEST, CHANGED } from "../../src/jobs/status.cjs";
function fixture(t, executeTool) {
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
    tools: [{ name: "read-fake" }],
    executeTool,
  };
  const emit = async (k, x) => {
    let r;
    for (const h of [...(handlers.get(k) ?? [])]) r = (await h(x, ctx)) ?? r;
    return r;
  };
  emit("session_start", {});
  t.after(() => emit("session_shutdown", {}));
  return {
    emit,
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
          .get("background_" + n)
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
for (const onMount of [true, false]) test('widget failure cannot destroy handles or prevent cleanup: mount=' + onMount, async t => {
  const f = fixture(t, async () => ({ result: { structuredContent: 'unchanged' } }));
  let called = false;
  Object.assign(f.ctx, { mode: 'tui', hasUI: true, ui: { setWidget(_, factory) {
    if (!!factory === onMount) { called = true; throw Error('UI disposed'); }
  } } });
  await f.emit('session_start', {});
  f.busy();
  const {id} = await f.call('watch', {tool: 'read-fake', args: {}, label: 'private label'});
  const status = f.snapshot();
  assert.equal(status.rosterVisible, onMount ? undefined : true);
  assert.doesNotMatch(JSON.stringify(status), /private label/);
  assert.equal((await f.call('read', {id, view:'status'})).state, 'waiting');
  await f.emit('session_tree', {});
  assert.equal(called, true);
  assert.equal(f.snapshot().rosterVisible, undefined);
  assert.equal(f.snapshot().items.length, 0);
});

test("attach to retained exit once; queued activation projects evidence only for its owner", async (t) => {
  const f = fixture(t);
  const { id } = await f.call("run", {
    command: "echo needle; exit 143",
    label: "sensitive",
  });
  await until(async () => (await f.call("read", { id })).state === "finished");
  assert.equal(f.sent.length, 0);
  const a = await f.call("watch", { jobId: id });
  assert.deepEqual(a, await f.call("watch", { jobId: id }));
  assert.equal((await f.call("read", { id })).watchId, a.id);
  assert.equal((await f.call("read", a)).linkedJobId, id);
  await until(() => f.sent.length);
  let token = f.sent[0];
  assert.ok(!JSON.stringify(token).includes("needle"));
  const { message } = await f.emit("message_end", { message: { ...token, role: "custom" } });
  assert.match(message.content, /needle/);
  assert.match(message.content, /143/);
  await f.emit("context_with_system", { messages: [message] });
  await f.emit("agent_settled", {});
  assert.equal(f.snapshot().quiescence, "idle");
  assert.deepEqual(a, await f.call("watch", { jobId: id }));
  await f.emit("session_tree", {});
  assert.equal(
    await f.emit("message_end", { message: { ...token, role: "custom" } }),
    undefined,
  );
  assert.equal(await f.emit("context_with_system", { messages: [message] }), undefined);
});
test("cancel exit watch leaves live job, permits rearm; stop job suppresses unsent wake", async (t) => {
  const f = fixture(t);
  f.busy();
  let { id, watchId } = await f.call("run", {
    command: "sleep 10",
    wakeOnExit: true,
  });
  await f.call("cancel", { id: watchId });
  assert.notEqual((await f.call("read", { id })).state, "finished");
  const w = await f.call("watch", { jobId: id });
  assert.notEqual(w.id, watchId);
  await f.call("cancel", { id });
  await until(async () => (await f.call("read", { id })).state === "finished");
  assert.equal((await f.call("read", w)).state, "cancelled");
  assert.equal(f.sent.length, 0);
});
test("queued checks are FIFO, skip cancellations, and never run after navigation", async t => {
  const issued = [], releases = [];
  const f = fixture(t, (_, { n }) => new Promise(resolve => {
    issued.push(n);
    releases.push(() => resolve({ result: { structuredContent: n } }));
  }));
  const watches = await Promise.all(Array.from({ length: 128 }, (_, n) =>
    f.call("watch", { tool: "read-fake", args: { n } })));
  await until(() => issued.length === 16);
  await delay(20);
  await f.call("cancel", watches[16]);
  releases[0]();
  await until(() => issued.length === 17);
  assert.equal(issued.at(-1), 17);
  await f.emit("session_tree", {});
  for (const release of releases) release();
  await until(() => f.snapshot().quiescence === "idle");
  assert.equal(issued.length, 17);
});
test("ignored abort retains physical sample slots over navigation; snapshots exclude inputs", async (t) => {
  let releases = [];
  const f = fixture(t, () => new Promise((r) => releases.push(r)));
  for (let i = 0; i < 16; i++)
    await f.call("watch", {
      tool: "read-fake",
      args: { secret: "hidden" },
      filter: ".",
    });
  await until(() => releases.length === 16);
  await f.emit("session_tree", {});
  assert.equal(f.snapshot().counts.inFlightSamples, 16);
  let w = await f.call("watch", { tool: "read-fake", args: {}, filter: "." });
  await delay(40);
  assert.equal(releases.length, 16);
  await f.call("cancel", w);
  assert.equal(f.snapshot().quiescence, "busy");
  for (const r of releases) r({ result: { content: [] } });
  await until(() => f.snapshot().quiescence === "idle");
  assert.doesNotMatch(JSON.stringify(f.snapshot()), /secret|hidden/);
});
test("tool watch accepts false as evidence; status event does not include result", async (t) => {
  const f = fixture(t, async () => ({
    result: { structuredContent: { secret: false } },
  }));
  let snaps = [];
  f.events.on(CHANGED, (s) => snaps.push(s));
  await f.call("watch", { tool: "read_fake", args: {}, filter: ".secret" });
  await until(() => f.sent.length);
  const { message } = await f.emit("message_end", { message: { ...f.sent[0], role: "custom" } });
  await f.emit("context_with_system", { messages: [message] });
  assert.match(message.content, /"evidence":"false"/);
  assert.doesNotMatch(JSON.stringify(snaps), /secret|evidence/);
});
test("raw watch calls reject obsolete fields before creating or reusing a watch", async (t) => {
  const f = fixture(t);
  const spec = f.tools.get("background_watch");
  assert.equal(f.tools.size, 5);
  assert.equal(spec.parameters.additionalProperties, false);
  assert.equal(Object.hasOwn(spec.parameters.properties, "intent"), false);
  assert.deepEqual(spec.reachesTools({ jobId: "j" }), []);
  assert.deepEqual(spec.reachesTools({ tool: "read-fake" }), ["read-fake"]);
  const { id: jobId } = await f.call("run", { command: "sleep 30" });
  for (const params of [{}, { jobId }, { tool: "read-fake", args: {} }])
    await assert.rejects(f.call("watch", { ...params, intent: "check" }), /intent/);
  assert.equal((await f.call("read", { id: jobId })).watchId, undefined);
  assert.equal(f.snapshot().counts.waitingWatches, 0);
  const w = await f.call("watch", { jobId });
  await assert.rejects(f.call("watch", { jobId, intent: "check" }), /intent/);
  assert.deepEqual(await f.call("watch", { jobId }), w);
});
test("invalid watch parameters are rejected; large arguments are accepted", async (t) => {
  const f = fixture(t);
  await assert.rejects(f.call("watch", { jobId: "x", filter: "." }), /choose/);
  const w = await f.call("watch", {
    tool: "read-fake",
    args: { key: "x".repeat(1024 * 1024) },
    filter: "empty",
  });
  assert.match(w.id, /^watch_/);
});
test("change detection ignores object key order, not array order or changed values", () => {
  const baseline = '[{"a":0,"b":{"x":1,"y":2}},null]';
  const reordered = { b: { y: 2, x: 1 }, a: 0 };
  assert.equal(changed([reordered, null], baseline), "");
  for (const value of [[null, reordered], [{ ...reordered, a: 1 }, null], null])
    assert.equal(changed(value, baseline), JSON.stringify(value));
});

test("no filter: first sample is private, identical samples wait, null and false wake without jq", async (t) => {
  const old = process.env.PATH;
  process.env.PATH = "";
  t.after(() => { process.env.PATH = old; });
  const calls = [0, 0];
  const f = fixture(t, async (_, { i }) => ({
    result: { structuredContent: ++calls[i] < 3 ? { key: "baseline" } : [null, false][i] },
  }));
  f.busy();
  const watches = await Promise.all([0, 1].map((i) => f.call("watch", {
    tool: "read-fake", args: { i }, intervalSeconds: 1, timeoutSeconds: 5,
  })));
  await until(() => calls.every((n) => n >= 2));
  for (const w of watches) {
    const r = await f.call("read", w);
    assert.equal(r.state, "waiting");
    assert.equal(r.deadlineAt - r.startedAt, 5000);
    assert.equal(r.intervalSeconds, 1);
    assert.doesNotMatch(JSON.stringify(r), /baseline/);
  }
  await until(() => f.snapshot().counts.readyNotices === 2);
  const results = await Promise.all(watches.map((w) => f.call("read", w)));
  assert.deepEqual(results.map((r) => r.evidence), ["null", "false"]);
  assert.deepEqual(calls, [3, 3]);
});
test("an explicit filter without jq wakes with a check error, not a change watch", async (t) => {
  const old = process.env.PATH;
  process.env.PATH = "";
  t.after(() => { process.env.PATH = old; });
  const f = fixture(t, async () => ({ result: { structuredContent: true } }));
  const w = await f.call("watch", { tool: "read-fake", args: {}, filter: "." });
  await until(() => f.sent.length);
  const r = await f.call("read", w);
  assert.equal(r.outcome, "check_error");
  assert.match(r.evidence, /jq is required for explicit filters/);
});
test("source failures preserve the tool's message, including oversized evidence", async (t) => {
  const reason = "fixture missing key 42\n".repeat(5000);
  const f = fixture(t, async () => ({
    isError: true, result: { content: [{ type: "text", text: reason }], structuredContent: {} },
  }));
  const w = await f.call("watch", { tool: "read-fake", args: {} });
  await until(() => f.sent.length);
  const r = await f.call("read", w);
  assert.equal(r.outcome, "tool_error");
  assert.equal(r.truncated, true);
  assert.match(r.evidence, /missing key 42/);
  assert.equal(await readFile(r.evidenceFile, "utf8"), reason);
  assert.equal((await stat(r.evidenceFile)).mode & 0o777, 0o600);
  await f.emit("session_tree", {});
  await assert.rejects(stat(r.evidenceFile), { code: "ENOENT" });
});
test("background controls cannot be scheduled, directly or through a reader", async (t) => {
  const f = fixture(t, () => f.call("run", { command: "true" }));
  for (const tool of ["background_run", "background_watch", "background_cancel"]) {
    f.ctx.tools.push({ name: tool });
    await assert.rejects(f.call("watch", { tool, args: {} }), /recursive/);
  }
  const w = await f.call("watch", { tool: "read-fake", args: {} });
  await until(() => f.sent.length);
  assert.match((await f.call("read", w)).evidence, /recursive/);
  assert.equal(f.snapshot().counts.runningJobs, 0);
});
test("list continuations enumerate every handle even if a previous page stops", async (t) => {
  const f = fixture(t, async () => ({ result: { structuredContent: 0 } }));
  const ids = await Promise.all(Array.from({ length: 500 }, async () =>
    (await f.call("watch", { tool: "read-fake", args: {}, label: "a".repeat(200) })).id));
  const seen = [];
  let after;
  do {
    const page = await f.call("list", { after });
    assert.ok(Buffer.byteLength(JSON.stringify(page)) <= 51200);
    seen.push(...page.items.map((x) => x.id));
    assert.equal(page.omitted ?? 0, ids.length - seen.length);
    after = page.next;
    if (after) await f.call("cancel", { id: after });
  } while (after);
  assert.deepEqual(seen, ids);
});
