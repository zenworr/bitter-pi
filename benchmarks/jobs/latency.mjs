// node benchmarks/jobs/latency.mjs — timer delay during output capture and jq polling.
import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import { setTimeout as delay } from "node:timers/promises";
import '../../extensions/jobs.ts';
import { controller } from "../../src/jobs/controller.cjs";

for (const workload of ["idle", "output", "watches"]) {
  const handlers = {};
  let events = 0, polls = 0;
  const jobs = controller({
    on(name, fn) { handlers[name] = fn; return () => {}; },
    events: { on() {}, emit() { events++; } },
  });
  const ctx = {
    cwd: tmpdir(),
    sessionManager: { getSessionId: () => workload },
    tools: [{ name: "status" }],
    async executeTool() {
      polls++;
      return { result: { structuredContent: { ready: false } } };
    },
    isIdle: () => true,
    hasPendingMessages: () => false,
  };
  await handlers.session_start({}, ctx);
  try {
    const before = process.memoryUsage().rss;
    const start = performance.now();
    let output;
    if (workload === "output") {
      output = await jobs.start({ command: "head -c 67108864 /dev/zero" }, ctx);
    } else if (workload === "watches") {
      for (let i = 0; i < 32; i++) {
        await jobs.start({ command: "exec sleep 30" }, ctx);
        await jobs.watch({ tool: "status", args: {}, filter: "select(.ready)", intervalSeconds: 1 }, ctx);
      }
    }
    const armed = performance.now(), initialEvents = events;
    const cpu = process.cpuUsage(), gaps = [];
    while (performance.now() - armed < 2500) {
      const t = performance.now();
      await delay(5);
      gaps.push(performance.now() - t - 5);
    }
    if (output) {
      const result = await jobs.read({ ...output, waitSeconds: 10 });
      assert.equal(result.exitCode, 0);
      assert.equal(result.cursor, 67108864);
    } else if (workload === "watches") {
      const counts = jobs.snapshot().counts;
      assert.equal(counts.runningJobs, 32);
      assert.equal(counts.waitingWatches, 32);
      assert.ok(polls >= 32);
    }
    const { user, system } = process.cpuUsage(cpu);
    gaps.sort((a, b) => a - b);
    console.log(JSON.stringify({
      workload, cpuMs: (user + system) / 1000, armMs: armed - start, polls, statusEvents: events - initialEvents,
      p95DelayMs: gaps[Math.floor(gaps.length * 0.95)], maxDelayMs: gaps.at(-1),
      rssDeltaMiB: (process.memoryUsage().rss - before) / 2 ** 20,
    }));
  } finally {
    await handlers.session_shutdown();
  }
}
