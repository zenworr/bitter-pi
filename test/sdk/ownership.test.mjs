import assert from 'node:assert/strict';
import { setImmediate as tick, setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { createCodemodeExtension } from '@earendil-works/pi-coding-agent';
import { fauxAssistantMessage } from '@earendil-works/pi-ai';
import { call, launch, open, workspace } from './fixture.mjs';

const empty = { content: [], details: {} };
const cm = () => createCodemodeExtension({ models: false });
const register = (pi, execute) => pi.registerTool({ name: 'lease', label: 'Lease', description: 'Lease',
  parameters: { type: 'object', properties: { who: { type: 'string' } } }, execute });
const run = ({ session }) => async (name, args) => (await session.getToolDefinition(name).execute('test', args,
  undefined, undefined, session.extensionRunner.createToolContext('test'))).structuredContent;
const untilAbort = signal => new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
const usage = input => ({ input, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: input,
  cost: { input, output: 0, cacheRead: 0, cacheWrite: 0, total: input } });

for (const jobsFirst of [true, false]) {
  // A warm agent owns a lease until session_shutdown. A sibling job needs
  // that release to finish flushing a common resource. No dependency cycle.
  test(`shutdown joins both controllers concurrently (Jobs first: ${jobsFirst})`, { timeout: 15000 }, async t => {
    const ready = Promise.withResolvers(), released = Promise.withResolvers(), done = [];
    function probe(pi) {
      let owner;
      register(pi, async (_, { who }, signal) => {
        owner = who;
        if (who === 'job') { ready.resolve(); await untilAbort(signal); }
        return empty;
      });
      pi.on('session_shutdown', async () => {
        if (!owner) return;
        if (owner === 'agent') released.resolve();
        if (owner === 'job') await released.promise;
        done.push(owner);
      });
    }
    const root = await open(t, {
      cwd: workspace(), codemode: true, jobsFirst, extensions: [cm(), probe],
      respond: r => r.results.lease === undefined ? call('lease', { who: 'agent' }) : 'lease acquired',
    });
    const invoke = run(root);
    const { id } = await invoke('agent_run', launch('leaf'));
    assert.equal((await invoke('wait', { completionOf: id })).results[0].state, 'completed');
    await invoke('job_run', { code: `await tools.lease({ who: 'job' })` });
    await ready.promise;
    await root.close();
    assert.equal(root.events.find(e => e.type === 'jobs:end').reason, 'cancelled');
    assert.deepEqual(done, ['agent', 'job']);
  });

  // The program and the root can both reach shutdown of the same child.
  // Merely suppressing duplicate disposal lets one waiter return too early.
  test(`program end joins its own warm delegate (Jobs first: ${jobsFirst})`, { timeout: 15000 }, async t => {
    const ready = Promise.withResolvers(), gate = Promise.withResolvers(), blocked = Promise.withResolvers();
    const ended = Promise.withResolvers(), trace = [];
    function probe(pi) {
      let delegate;
      register(pi, async () => { ready.resolve(); return empty; });
      pi.on('before_agent_start', e => { delegate = e.prompt === 'task'; });
      pi.on('session_shutdown', async () => {
        if (!delegate) return;
        trace.push('agent shutdown');
        blocked.resolve();
        await gate.promise;
        trace.push('agent released');
      });
      pi.events.on('bitter-pi:jobs:end', () => { trace.push('job end'); ended.resolve(); });
    }
    const root = await open(t, { cwd: workspace(), jobsFirst, codemode: true, extensions: [cm(), probe], respond: () => 'done' });
    await run(root)('job_run', { code: `
      const { id } = await tools.agent_run(${JSON.stringify(launch('leaf'))});
      await tools.wait({ completionOf: id });
      await tools.lease({});
      await tools.sleep({ seconds: 30 });
    ` });
    await ready.promise;
    const closing = root.close();
    try {
      await blocked.promise;
      await Promise.race([delay(250, null, { ref: false }), ended.promise]);
    } finally { gate.resolve(); await closing; }
    assert.deepEqual(trace, ['agent shutdown', 'agent released', 'job end']);
  });

  for (const raw of [false, true]) test(`live provider, binding, queue and metered job (Jobs first: ${jobsFirst}, raw: ${raw})`,
    { timeout: 15000 }, async t => {
      const running = Promise.withResolvers(), working = Promise.withResolvers(), binding = Promise.withResolvers();
      const release = Promise.withResolvers(), stops = [], shutdown = [];
      let sessions = 0, calls = 0, closed = false;
      function probe(pi) {
        let number;
        pi.on('session_start', async () => {
          number = ++sessions;
          if (number === 2) { binding.resolve(); await release.promise; }
        });
        pi.on('session_shutdown', () => { shutdown.push(number); });
        register(pi, async (_, args, signal) => {
          working.resolve();
          await untilAbort(signal);
          stops.push('job');
          await release.promise;
          return { ...empty, usage: usage(7) };
        });
      }
      const log = t.mock.method(console, 'error', () => {});
      const root = await open(t, {
        cwd: workspace(), jobsFirst, codemode: true, settings: { maxConcurrent: 2, reportUsage: true },
        extensions: [cm(), pi => { register(pi, async () => { throw Error('wrong meter'); }); }], childExtensions: [cm(), probe],
        respond: async (_, opts) => {
          if (++calls !== 1) return 'unexpected';
          running.resolve();
          await untilAbort(opts.signal);
          stops.push('provider');
          await release.promise;
          return fauxAssistantMessage('cancelled', { stopReason: 'aborted' });
        },
      });
      const sm = root.session.sessionManager, invoke = run(root);
      const live = await invoke('agent_run', launch('leaf'));
      await running.promise;
      await invoke('agent_run', launch('leaf'));
      await binding.promise;
      assert.equal((await invoke('agent_run', launch('leaf'))).state, 'queued');
      await invoke('job_run', { code: 'await tools.lease({})' });
      await working.promise;
      const closing = raw ? root.session.dispose() : root.close().then(() => { closed = true; });
      try {
        await t.waitFor(() => assert.deepEqual(stops.sort(), ['job', 'provider']));
        assert.equal(closed, false);
      } finally { release.resolve(); await closing; }
      if (raw) await t.waitFor(() => assert.equal(shutdown.length, 3));
      assert.deepEqual(shutdown.sort(), [1, 2, 3]);
      await tick();
      const charges = sm.getBranch().filter(e => e.type === 'usage').map(e => [e.kind, e.usage.totalTokens]);
      const ends = root.events.filter(e => e.type.endsWith(':end')).map(e => e.state || e.reason);
      assert.equal(calls, 1);
      assert.equal(sessions, 3);
      if (raw) {
        assert.deepEqual(ends, []);
        assert.deepEqual(charges, []);
        for (const entry of log.mock.calls) assert.match(String(entry.arguments[0]), /Could not confirm.*usage/);
      } else {
        assert.equal(log.mock.callCount(), 0);
        assert.deepEqual(ends.sort(), ['cancelled', 'stopped', 'stopped', 'stopped']);
        const record = sm.getBranch().findLast(e => e.customType === 'subagents:record' && e.data.id === live.id).data;
        assert.ok(record.ownUsage.totalTokens > 0);
        assert.deepEqual(charges.sort(), [['job', 7], ['subagent', record.ownUsage.totalTokens]]);
      }
    });
}
