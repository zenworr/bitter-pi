import test from "node:test";
import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import '../../extensions/jobs.ts';
import { delivery } from "../../src/jobs/notices.cjs";
import { controller } from "../../src/jobs/controller.cjs";
function hooks() {
  const handlers = new Map(),
    events = { on() {}, emit() {} };
  return {
    handlers,
    events,
    on(k, h) {
      handlers.set(k, h);
      return () => handlers.delete(k);
    },
  };
}
test("a large batch stays within the context-sized budget; grace cannot retire a competing run", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const pi = hooks(),
    items = Array.from({ length: 8 }, (_, i) => ({
      id: `watch_${i}`,
      state: "ready",
      source: "reader",
      outcome: "match",
      evidence: '\\"'.repeat(200000),
    }));
  let idle = true,
    token;
  pi.sendMessage = (x) => {
    token = x;
    idle = false;
  };
  const d = delivery(
    pi,
    () => ({
      isIdle: () => idle,
      hasPendingMessages: () => false,
    }),
    () => items.filter((x) => !x.sent),
    (x) => (x.sent = true),
    () => {},
  );
  d.notify();
  t.mock.timers.tick(1);
  t.mock.timers.tick(60000);
  const { message: m } = pi.handlers.get("message_end")({ message: { ...token, role: "custom" } });
  pi.handlers.get("context_with_system")({ messages: [m] });
  // The header and all evidence share Pi's 50 KiB budget.
  assert(
    Buffer.byteLength(m.content) <= 50 * 1024,
    Buffer.byteLength(m.content),
  );
  for (const line of m.content.split("\n").slice(1)) {
    const ev = JSON.parse(JSON.parse(line).evidence);
    assert.match(ev.note, /background_read/);
  }
  pi.handlers.get("agent_settled")({});
  assert.equal(d.pending(), false);
  d.reset();
});
test("one wake packs hundreds of small results in order without a fixed item quota", (t) => {
  const pi = hooks();
  const items = Array.from({ length: 300 }, (_, i) => ({
    id: "watch_" + i, source: "fixture", outcome: "match", evidence: String(i),
  }));
  const d = delivery(pi, () => ({ sessionManager: { getLeafId() {} } }), () => items, () => {}, () => {});
  t.after(() => d.reset());
  d.watch();
  const r = pi.handlers.get("agent_before_settle")({ outcome: "completed", entries: [] });
  assert.equal(r.entries.length, 1);
  assert.ok(Buffer.byteLength(r.entries[0].content) <= 51200);
  const rows = r.entries[0].content.split("\n").slice(1).map(JSON.parse);
  assert.deepEqual(rows.map((x) => x.id), items.map((x) => x.id));
});
test("a failing projection does not starve later checks", async () => {
  const pi = hooks();
  pi.sendMessage = () => {};
  const ctx = {
    sessionManager: { getSessionId: () => "src" },
    isIdle: () => true,
    hasPendingMessages: () => false,
    tools: [{ name: "query" }],
    executeTool: async (_, p) => ({
      result: { structuredContent: p.bad ? 1 : false },
    }),
  };
  const c = controller(pi);
  pi.handlers.get("session_start")({}, ctx);
  try {
    const ids = [];
    // ".[0]" on a number is a jq error; the third watch must still run.
    for (const bad of [true, true, false])
      ids.push(
        (
          await c.watch(
            { tool: "query", args: { bad }, filter: bad ? ".[0]" : "." },
            ctx,
          )
        ).id,
      );
    for (let i = 0; i < 100 && ids.some((id) => !c.read({ id }).outcome); i++)
      await delay(10);
    assert.deepEqual(
      ids.map((id) => c.read({ id }).outcome),
      ["check_error", "check_error", "match"],
    );
    assert.equal(c.snapshot().counts.inFlightSamples, 0);
  } finally {
    await pi.handlers.get("session_shutdown")();
  }
});
