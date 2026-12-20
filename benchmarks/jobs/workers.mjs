import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';

// Same agent width, probe and arrival barrier throughout. Direct needs no worker
// sweep. The second root issues a foreground Code Mode turn at first probe entry.
export async function workers({ mode, limit, width, smoke, ai, faux, open, probe, now, stats, meter, until }) {
  const held = mode === 'held', holdMs = 100;
  const parent = await open(width), front = await open(2);
  const ceilings = [];
  let bashInherited;
  function check(slots, jobs) {
    const value = Number(process.env.PI_CODEMODE_MAX_WORKERS);
    assert.equal(value, limit ?? slots + 1 + jobs);
    ceilings.push(value);
  }
  check(width, 0);
  if (held) {
    // One sleeping program per root, distinct from the worker held waiting on agents.
    const roots = [parent, front];
    const warm = await parent.finish(await parent.launch({ code: 'return 42' }), 'completed');
    assert.match(warm.output, /42\s*$/);
    const ids = await Promise.all(roots.map(r => r.launch({ code: 'await tools.sleep({seconds: 300})' })));
    await until(() => probe.sleeps === 2, () => Promise.all(roots.map((r, i) => r.running(ids[i]))));
    check(width, 2);
    const high = await open(1024);
    check(1024, 2);
    await high.close();
    check(width, 2);
    const id = await parent.launch({ command: 'printf %s "${PI_CODEMODE_MAX_WORKERS-unset}"' });
    const bash = await parent.finish(id);
    bashInherited = bash.output;
    assert.equal(bashInherited, String(limit ?? 'unset'));
  }
  const { fauxAssistantMessage: reply, fauxToolCall, contentText } = ai;
  const call = (name, args) => reply(fauxToolCall(name, args), { stopReason: 'toolUse' });
  const code = source => call('codemode', { code: source });
  async function wave(n) {
    const tasks = Array.from({ length: n }, (_, i) => ({ prompt: `task-${i}`, description: 'fixture',
      subagent_type: 'general-purpose', notify: false }));
    const gate = Promise.withResolvers(), first = Promise.withResolvers();
    const arrivals = new Set(), starts = new Map(), answers = new Map(), timeouts = new Set();
    const queued = [], created = [];
    let release, stop, frontIndex, active = 0, peak = 0;
    const worker = () => created.push(now());
    probe.run = async id => {
      assert(!starts.has(id));
      starts.set(id, now());
      if (id === 'front') return;
      peak = Math.max(peak, ++active);
      first.resolve();
      await delay(holdMs);
      active--;
    };
    const calls = 2 * (n + 1 + Number(held)), before = faux.state.callCount;
    faux.setResponses(Array(calls).fill(async ({ messages }) => {
      const last = messages.at(-1), id = contentText(messages.findLast(m => m.role === 'user').content);
      if (last.role === 'user') {
        if (id === 'parent') return code(`
          const tasks = ${JSON.stringify(tasks)};
          const accepted = await Promise.all(tasks.map(t => tools.agent_run(t)));
          const { results } = await tools.wait({completionOf:accepted.map(r => r.id)});
          if (!results.every((r,i) => r.state === 'completed' && r.result === 'ok:' + tasks[i].prompt)) throw Error('agent result');
          return 'collected:' + results.length + '!';`);
        if (id !== 'front') {
          assert(!arrivals.has(id) && tasks.some(t => t.prompt === id));
          arrivals.add(id);
          if (arrivals.size === n) {
            // Pi exposes no admission timestamp. Pair FIFO tool_call hooks with Node's
            // worker creation events (includes setup before admission, not VM boot).
            probe.dispatch = source => {
              if (source.includes('"front"')) frontIndex = queued.length;
              queued.push(now());
            };
            process.on('worker', worker);
            stop = meter(); release = now(); gate.resolve();
          }
          await gate.promise;
          if (mode === 'direct') return call('probe', { id });
        }
        return code(`return await tools.probe({id:${JSON.stringify(id)}})`);
      }
      assert.equal(last.role, 'toolResult');
      const text = contentText(last.content);
      if (last.isError && id !== 'parent' && /No codemode worker became free|timed out .*waiting for a free codemode worker/.test(text)) {
        timeouts.add(id);
      } else {
        const token = id === 'parent' ? `collected:${n}!` : `verified:${id}!`;
        assert(!last.isError && text.includes(token), text.slice(0, 400));
      }
      answers.set(id, now());
      return reply('ok:' + id);
    }));
    const watchdog = setTimeout(() => { throw Error(`Barrier stalled: ${arrivals.size}/${n}, ${starts.size} starts`); }, 100000);
    const start = now();
    try {
      const batch = held ? parent.session.prompt('parent') : Promise.all(tasks.map(t => parent.tool('agent_run', t)))
        .then(async receipts => (await parent.tool('wait', { completionOf: receipts.map(r => r.id) })).results);
      const foreground = first.promise.then(async () => {
        const t = now();
        await front.session.prompt('front');
        assert.equal(front.session.getLastAssistantText(), 'ok:front');
        return now() - t;
      });
      const results = await batch, end = now();
      const foregroundMs = await foreground, timing = stop();
      if (held) assert.equal(parent.session.getLastAssistantText(), 'ok:parent');
      else results.forEach((r, i) => {
        assert.equal(r.state, 'completed', r.error);
        assert.equal(r.result, 'ok:' + tasks[i].prompt);
      });
      assert.equal(faux.state.callCount - before, calls);
      assert.equal(answers.size, calls / 2);
      assert.equal(active, 0);
      assert.equal(queued.length, mode === 'direct' ? 1 : n + 1);
      assert.equal(created.length + timeouts.size, queued.length);
      assert.notEqual(frontIndex, undefined);
      // Do not mispair workers after an admission failure or pool foreground with agents.
      const queue = timeouts.size ? [] : created.map((t, i) => t - queued[i]);
      const [foregroundQueueMs] = queue.splice(frontIndex, 1);
      for (const id of [...arrivals, 'front']) assert.equal(starts.has(id), !timeouts.has(id));
      const successful = [...arrivals].filter(id => !timeouts.has(id));
      const batchMs = end - release;
      assert(peak > 0 && (mode === 'direct' || peak <= (limit ?? width + 3) - (held ? 3 : 0)));
      return { peak, barrierMs: release - start, batchMs, perSecond: successful.length * 1000 / batchMs,
        timeouts: n - successful.length, foregroundTimeout: timeouts.has('front'), foregroundMs,
        // Release to tool entry includes Pi dispatch, queue, worker startup and nested call.
        entry: successful.map(id => starts.get(id) - release),
        latency: successful.map(id => answers.get(id) - release),
        queue, foregroundQueueMs, ...timing };
    } finally {
      clearTimeout(watchdog); process.off('worker', worker); delete probe.dispatch;
    }
  }
  const warmWidth = smoke ? 1 : 4;
  await wave(warmWidth);
  const waves = [];
  for (let i = 0; i < (smoke ? 1 : 3); i++) waves.push(await wave(width));
  const end = now();
  await parent.close();
  check(2, held ? 1 : 0);
  await front.close();
  const shutdownMs = now() - end;
  const dist = key => stats(waves.flatMap(w => w[key]));
  return { holdMs, warmWidth, ceilings, bashInherited, shutdownMs, peakOverlap: dist('peak'), throughputPerSec: dist('perSecond'),
    releaseToEntryMs: dist('entry'), releaseToResultMs: dist('latency'), estimatedQueueMs: dist('queue'),
    foregroundMs: dist('foregroundMs'), timeoutRate: waves.reduce((s, w) => s + w.timeouts, 0) / (waves.length * width),
    waves: waves.map(({ entry, latency, queue, ...w }) => w) };
}
