import { AsyncLocalStorage } from "node:async_hooks";
import { getEventListeners } from "node:events";
import { setImmediate as tick } from "node:timers/promises";
import { describe, expect, it } from "vitest";
import { FairTurnQueue } from "../../src/agents/fair-turn-queue.ts";

describe("FairTurnQueue", () => {
  it("releases a 64-way burst in order, preserving async context without waiting for any run to finish", async () => {
    const turns = new FairTurnQueue();
    const active: number[] = [];
    const context = new AsyncLocalStorage<number>();
    const started = Array.from({ length: 64 }, (_, id) => context.run(id, async () => {
      expect(await turns.wait()).toBe(true);
      expect(context.getStore()).toBe(id);
      active.push(id);
    }));
    await tick();
    expect(active).toEqual([0, 1]);
    await Promise.all(started);
    expect(active).toEqual(Array.from({ length: 64 }, (_, id) => id));
    await tick();
    expect(turns.wait()).toBe(true);
    turns.close();
  });

  it("unlinks cancelled waiters and releases listeners after admission", async () => {
    const turns = new FairTurnQueue();
    const first = new AbortController();
    const second = new AbortController();
    expect(turns.wait()).toBe(true);
    const cancelled = turns.wait(first.signal);
    const admitted = turns.wait(second.signal);
    first.abort();
    expect(await cancelled).toBe(false);
    expect(turns.wait(first.signal)).toBe(false);
    expect(await admitted).toBe(true);
    expect(getEventListeners(first.signal, "abort")).toHaveLength(0);
    expect(getEventListeners(second.signal, "abort")).toHaveLength(0);
    turns.close();
  });

  it("does not start any pending or future work after disposal", async () => {
    const turns = new FairTurnQueue();
    expect(turns.wait()).toBe(true);
    const pending = [turns.wait(), turns.wait()];
    turns.close();
    turns.close();
    expect(await Promise.all(pending)).toEqual([false, false]);
    expect(turns.wait()).toBe(false);
  });
});
