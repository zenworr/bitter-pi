// node benchmarks/jobs/latency.mjs — timer delay during output capture and concurrent jobs.
import assert from "node:assert/strict";
import { setup } from "../../test/jobs/harness.mjs";
import { setTimeout as delay } from "node:timers/promises";
import { CHANGED } from '../../src/jobs/status.cjs';

for (const workload of ['idle', 'output', 'concurrent']) {
  let events = 0, close;
  const jobs = await setup({after(fn) { close = fn; }});
  jobs.events.on(CHANGED, () => { events++; });
  try {
    const before = process.memoryUsage().rss;
    const start = performance.now();
    let output;
    if (workload === "output") {
      output = await jobs.start("head -c 67108864 /dev/zero");
    } else if (workload === "concurrent") {
      for (let i = 0; i < 32; i++) {
        await jobs.start('exec sleep 30', {notify:true});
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
      const result = await jobs.read(output, 10000);
      assert.equal(result.exitCode, 0);
      assert.equal(result.bytes, 67108864);
    } else if (workload === "concurrent") {
      const items = (await jobs.rows()).filter(j => j.kind === "bash");
      assert.equal(items.length, 32);
      assert.ok(items.every(j => j.state === "running" && j.notice === "enabled"));
    }
    const { user, system } = process.cpuUsage(cpu);
    gaps.sort((a, b) => a - b);
    console.log(JSON.stringify({
      workload, cpuMs: (user + system) / 1000, armMs: armed - start, statusEvents: events - initialEvents,
      p95DelayMs: gaps[Math.floor(gaps.length * 0.95)], maxDelayMs: gaps.at(-1),
      rssDeltaMiB: (process.memoryUsage().rss - before) / 2 ** 20,
    }));
  } finally {
    await close();
  }
}
