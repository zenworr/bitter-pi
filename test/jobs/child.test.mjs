import test from "node:test";
import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import '../../extensions/jobs.ts';
import { controller } from "../../src/jobs/controller.cjs";

function child(t, patch) {
  const handlers = new Map(),
    sent = [];
  const pi = {
    on(k, fn) {
      handlers.set(k, fn);
      return () => handlers.delete(k);
    },
    sendMessage: (message) => sent.push(message),
    events: { on: (k, fn) => handlers.set(k, fn), emit() {} },
  };
  const ctx = {
    cwd: process.cwd(),
    sessionManager: { getSessionId: () => "child" },
    isIdle: () => true,
    hasPendingMessages: () => false,
    ...patch,
  };
  const bg = controller(pi);
  let owner;
  handlers.get("bitter-pi:jobs:child")({ attach: (o) => (owner = o) });
  owner.open();
  handlers.get("session_start")({}, ctx);
  t.after(() => handlers.get("session_shutdown")());
  return { owner, ctx, bg, handlers, sent };
}

async function until(fn) {
  for (let i = 0; i < 500; i++) {
    const value = fn();
    if (value) return value;
    await delay(10);
  }
  assert.fail("Timed out");
}

test("only enabled wakes need a settlement preview, starting before readiness", async (t) => {
  const { bg, ctx, owner, handlers } = child(t, { isIdle: () => false });
  const armed = () => handlers.has("agent_before_settle");
  assert.equal(armed(), false);
  const job = await bg.start({ command: "sleep 15" }, ctx);
  assert.equal(armed(), false);
  const toggle = enabled => bg.watch({ id: job.id, enabled }, ctx);
  toggle(true);
  assert.equal(armed(), true);
  const { changed } = owner.poll();
  toggle(false);
  await changed;
  assert.equal(armed(), false);
  assert.equal(owner.poll(), undefined);
  toggle(true);
  assert.equal(armed(), true);
  owner.close();
  owner.open();
  assert.equal(armed(), false);
});

test("an idle child wake is delivered only through the tracked runner", async (t) => {
  const { bg, ctx, owner, handlers, sent } = child(t);
  const { id } = await bg.start({ command: "echo proof", wakeOnExit: true }, ctx);
  const changed = owner.poll().changed;
  const message = await until(() => owner.poll()?.message);
  await changed;
  assert.deepEqual(sent, []);
  const result = handlers.get("message_end")({ message: { ...message, role: "custom" } });
  assert.match(result.message.content, /proof/);
  handlers.get("context_with_system")({ messages: [result.message] });
  assert.equal(bg.read({ id }).wake, "sent");
  assert.deepEqual(bg.watch({ id, enabled: true }, ctx), { id, changed: false, wake: "sent" });
  assert.equal(owner.poll(), undefined);
  owner.close();
  await assert.rejects(bg.start({ command: "true" }, ctx), /session changed/);
  owner.open();
  assert.equal(owner.poll(), undefined);
  await bg.start({ command: "true", wakeOnExit: true }, ctx);
  assert.ok(await until(() => owner.poll()?.message));
  assert.deepEqual(sent, []);
});

test("stop while delivery is waiting for idle revokes the wake across resume", async (t) => {
  const { bg, ctx, owner, sent } = child(t, { isIdle: () => false });
  const { id } = await bg.start({ command: "true", wakeOnExit: true }, ctx);
  await until(() => bg.read({ id }).wake === "pending");
  owner.close();
  ctx.isIdle = () => true;
  owner.open();
  assert.equal(bg.read({ id }).wake, "off");
  assert.equal(bg.read({ id }).state, "finished");
  assert.equal(owner.poll(), undefined);
  assert.deepEqual(sent, []);
});

test("an unconfirmed child wake fails the run rather than waiting for a human retry", async (t) => {
  const { bg, ctx, owner, sent } = child(t);
  const { id } = await bg.start({ command: "true", wakeOnExit: true }, ctx);
  await until(() => owner.poll()?.message);
  // The runner never acknowledged the activation. Advance past the idle grace period.
  const now = performance.now();
  t.mock.method(performance, "now", () => now + 31_000);
  await until(() => bg.read({ id }).deliveryError);
  assert.equal(bg.read({ id }).wake, "pending");
  assert.throws(() => owner.poll(), /Activation not confirmed/);
  owner.close();
  assert.deepEqual(sent, []);
});

test("stop invalidates prepared activations and cancels jobs without a wake", async (t) => {
  const { bg, ctx, owner, sent, handlers } = child(t);
  const { id } = await bg.start({ command: "sleep 15" }, ctx);
  assert.equal(owner.poll(), undefined);
  const ready = await bg.start({ command: "true", wakeOnExit: true }, ctx);
  const message = await until(() => owner.poll()?.message);
  owner.close();
  owner.open();
  assert.equal(handlers.get("message_end")?.({ message: { ...message, role: "custom" } }), undefined);
  await until(() => bg.read({ id }).state === "finished");
  assert.equal(bg.read({ id }).reason, "cancelled");
  assert.equal(bg.read(ready).wake, "off");
  assert.equal(owner.poll(), undefined);
  assert.deepEqual(sent, []);
});

test("a stop invalidates a concurrent job start and interrupts a waiting child", async (t) => {
  const { bg, ctx, owner, sent } = child(t);
  const live = await bg.start({ command: "exec sleep 60", wakeOnExit: true }, ctx);
  const waiting = owner.poll();
  const start = bg.start({ command: "true", wakeOnExit: true }, ctx);
  owner.close();
  owner.open();
  await assert.rejects(start, /session changed/);
  await waiting.changed;
  await until(() => !bg.snapshot().busy);
  assert.equal(bg.read(live).reason, "cancelled");
  assert.equal(bg.read(live).wake, "off");
  assert.deepEqual(bg.inspectAll().items.map(j => j.id), [live.id]);
  assert.equal(owner.poll(), undefined);
  assert.deepEqual(sent, []);
});
