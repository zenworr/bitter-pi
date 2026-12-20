import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';

const MiB = 2 ** 20;
function memory() {
  const { heapUsed, rss } = process.memoryUsage();
  return { rssMiB: rss / MiB, mainHeapMiB: heapUsed / MiB };
}
// Outside timings. RSS includes worker threads; fixture processes are separate.
async function snapshot() {
  await delay(50);
  global.gc();
  const handles = {};
  for (const kind of process.getActiveResourcesInfo()) handles[kind] = (handles[kind] ?? 0) + 1;
  return { ...memory(), handles };
}
function alive(pid) {
  try { process.kill(pid, 0); return true; }
  catch (e) { if (e.code === 'ESRCH') return false; throw e; }
}

export async function programs({ name, smoke, mcp, reads, sleepMs, open, probe, log, now, stats, meter, until }) {
  const root = await open();
  let started = 0, exited = 0;
  process.on('worker', worker => { started++; worker.once('exit', () => exited++); });
  const events = () => readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse);
  if (mcp) await until(() => !!root.session.getToolDefinition('mcp__fixture__replies'));
  const rootPid = mcp && events()[0].pid;
  const files = [], runs = [], row = { files, before: await snapshot() };
  const poll = name === 'poll';
  probe.run = key => {
    const run = runs.find(r => r.key === key);
    assert(!run.first);
    run.first = now();
  };
  async function start(cancel = false, count = 1) {
    const key = `run-${runs.length}`;
    const read = `async () => JSON.parse((await tools.mcp__fixture__replies({key:'${key}',change:${count}})).content[0].text).messages`;
    let code = `
      const verified = await tools.probe({id:'${key}'});
      if (!verified.includes('verified:${key}!')) throw Error('probe');
      ${mcp ? `const read = ${read}; const initial = await read();` : ''}
    `;
    if (cancel) code += `await tools.sleep({seconds: 300}); ${mcp ? 'await read();' : ''} throw Error('late');`;
    else if (count > 1) code += `
      const seen = new Set(initial.map(m => m.id));
      for (let i=1; i<${count}; i++) {
        await tools.sleep({seconds:${sleepMs / 1000}});
        const added = (await read()).filter(m => !seen.has(m.id));
        if (added.length) return added.map(m => m.text);
      } throw Error('no change');`;
    else code += mcp ? 'return initial.at(-1).text;' : 'return verified;';
    const run = { key, count, start: now() };
    runs.push(run);
    run.id = await root.launch({ code, timeoutSeconds: 120 });
    run.ack = now();
    return run;
  }
  async function finish(r, cancel = false) {
    if (cancel) {
      r.cancel = now();
      assert.equal((await root.tool('stop', { id: r.id })).id, r.id);
    }
    const j = await root.finish(r.id, cancel ? 'cancelled' : 'completed');
    r.end = now();
    assert(r.first);
    if (j.outputFile) files.push(j.outputFile);
    if (cancel) return r.end - r.cancel;
    const token = (mcp ? 'new:' : 'verified:') + r.key + '!';
    assert.equal(j.output.split(token).length, 2, j.output);
    assert(!j.output.includes('earlier'));
    return { ackMs: r.ack - r.start, firstToolMs: r.first - r.start, totalMs: r.end - r.start };
  }
  // Measure the first launch separately. Concurrent batches use the warm driver.
  row.cold = await finish(await start());
  if (!poll) {
    const samples = [], stop = meter();
    for (let i = 0; i < (smoke ? 2 : 11); i++) samples.push(await finish(await start()));
    row.serial = stop();
    for (const k of Object.keys(row.cold)) row.serial[k] = stats(samples.map(s => s[k]));
    row.idle = await snapshot();
    const cancelled = [];
    row.concurrent = smoke ? 2 : 4;
    for (let i = 0; i < (smoke ? 1 : 3); i++) {
      const expected = probe.sleeps + row.concurrent;
      const batch = await Promise.all(Array.from({ length: row.concurrent }, () => start(true)));
      await until(() => probe.sleeps === expected, () => Promise.all(batch.map(r => root.running(r.id))));
      assert.equal(Number(process.env.PI_CODEMODE_MAX_WORKERS), 11 + row.concurrent);
      if (!i) row.sleeping = await snapshot();
      cancelled.push(...await Promise.all(batch.map(r => finish(r, true))));
    }
    row.cancelToFinishedMs = stats(cancelled);
  } else {
    // One uninterrupted script per job. Checkpoints follow actual nested calls,
    // not the truncated transcript. No forced collections during the run.
    row.concurrent = 2;
    row.progress = [];
    let total = 0;
    const stop = meter(), cpu = process.cpuUsage(), t = now();
    probe.read = () => {
      if (++total % 256 && total !== reads * row.concurrent) return;
      const { user, system } = process.cpuUsage(cpu);
      row.progress.push({ total, ms: now() - t, cpuMs: (user + system) / 1000, ...memory() });
    };
    const jobs = await Promise.all(Array.from({ length: row.concurrent }, () => start(false, reads)));
    const times = await Promise.all(jobs.map(r => finish(r)));
    row.timing = { ...stop(), totalMs: stats(times.map(r => r.totalMs)) };
    assert.equal(total, reads * row.concurrent);
    assert.equal(probe.sleeps, (reads - 1) * row.concurrent);
  }
  const inventory = await root.tool('processes', {});
  assert(!readFileSync(inventory.path, 'utf8').includes('"state":"running"'));
  assert.equal(Number(process.env.PI_CODEMODE_MAX_WORKERS), 11);
  row.retained = inventory.count - 1;
  assert.equal(row.retained, runs.length);
  row.settled = await snapshot();
  row.settled.liveWorkers = started - exited;
  const shutdown = now();
  await root.close();
  row.shutdownMs = now() - shutdown;
  if (mcp) {
    const trace = events(), connections = trace.filter(e => !e.seq), calls = trace.filter(e => e.seq);
    const children = new Set(calls.map(e => e.pid));
    assert(!children.has(rootPid));
    assert.equal(children.size, runs.length);
    assert.equal(connections.length, runs.length + 1);
    assert.equal(calls.length, runs.reduce((n, r) => n + r.count, 0));
    const first = [], gaps = [];
    for (const r of runs) {
      const list = calls.filter(e => e.key === r.key);
      assert.equal(list.length, r.count);
      first.push(list[0].at - r.start);
      for (const [i, e] of list.entries()) {
        assert.equal(e.seq, i + 1);
        assert.equal(e.pid, list[0].pid);
        if (i) (gaps[Math.floor((i - 1) / 128)] ??= []).push(e.at - list[i - 1].at);
      }
    }
    // Observed server-to-server intervals include the programmed sleep and IPC.
    row.cold.firstReadMs = first.shift();
    row.fixture = { connections: connections.length, childProcesses: children.size, calls: calls.length,
      firstReadMs: stats(first), gapMsBy128Reads: gaps.map(stats),
      sampledPeakMiB: stats([...children].map(pid => Math.max(...calls.filter(c => c.pid === pid).map(c => c.rss)) / MiB)) };
    await until(() => connections.every(c => !alive(c.pid)));
    assert.equal(events().length, trace.length);
  }
  await until(() => started === exited);
  assert.equal(started, runs.length);
  row.workersStarted = started;
  row.closed = await snapshot();
  return row;
}
