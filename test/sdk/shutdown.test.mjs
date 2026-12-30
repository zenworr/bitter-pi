import assert from 'node:assert/strict';
import { setImmediate, setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { createCodemodeExtension } from '@earendil-works/pi-coding-agent';
import { call, launch, open, workspace } from './fixture.mjs';

async function launchBoth({ session }, code) {
  const ctx = session.extensionRunner.createToolContext('launch');
  await session.getToolDefinition('agent_run').execute('agent', launch('leaf'), undefined, undefined, ctx);
  await session.getToolDefinition('job_run').execute('job', { code }, undefined, undefined, ctx);
}

// Pi awaits shutdown listeners in registration order. A controller that has
// already reached teardown must not delay cancellation of its sibling.
for (const jobsFirst of [false, true]) test(`both controllers stop before cleanup joins (Jobs first: ${jobsFirst})`,
  { timeout: 15000 }, async t => {
    const ready = Promise.withResolvers(), cleaning = Promise.withResolvers(), release = Promise.withResolvers();
    const started = [], aborted = [], stopped = Promise.withResolvers();
    function probe(pi) {
      let owner;
      pi.registerTool({ name: 'hold', label: 'Hold', description: 'Hold',
        parameters: { type: 'object', properties: { who: { type: 'string' } } },
        async execute(_, { who }, signal) {
          owner = who;
          started.push(who);
          const done = Promise.withResolvers();
          signal.addEventListener('abort', () => {
            aborted.push(who);
            if (aborted.length === 2) stopped.resolve();
            done.resolve();
          }, { once: true });
          if (started.length === 2) ready.resolve();
          await Promise.race([done.promise, release.promise]);
          return { content: [], details: {} };
        },
      });
      pi.on('session_shutdown', async () => {
        if (owner !== (jobsFirst ? 'job' : 'agent')) return;
        cleaning.resolve();
        await release.promise;
      });
    }
    const root = await open(t, {
      cwd: workspace(), codemode: true, jobsFirst, extensions: [createCodemodeExtension({ models: false }), probe],
      respond: () => call('hold', { who: 'agent' }),
    });
    await launchBoth(root, `await tools.hold({ who: 'job' })`);
    await ready.promise;
    const closing = root.close();
    try {
      await cleaning.promise;
      await Promise.race([stopped.promise, delay(1000, null, { ref: false })]);
      assert.deepEqual(aborted.sort(), ['agent', 'job']);
    } finally { release.resolve(); await closing; }
    assert.equal(root.events.find(e => e.type === 'jobs:end').reason, 'cancelled');
    assert.equal(root.events.find(e => e.type === 'agents:end').state, 'stopped');
    assert.equal(root.requests.length, 1);
  });

test('direct disposal stops both children during binding; runtime disposal joins their single cleanup',
  { timeout: 10000 }, async t => {
    const ready = Promise.withResolvers(), release = Promise.withResolvers(), children = [];
    function acquire(pi) {
      const log = [];
      pi.on('session_start', async () => {
        children.push(log);
        if (children.length === 2) ready.resolve();
        await release.promise;
        log.push('acquired');
      });
      pi.on('before_agent_start', () => { log.push('dispatch'); });
      pi.on('session_shutdown', () => { log.push('released'); });
    }
    const root = await open(t, {
      cwd: workspace(), codemode: true, extensions: [createCodemodeExtension({ models: false })],
      childExtensions: [acquire],
    });
    await launchBoth(root, 'return 3;');
    await ready.promise;
    root.session.dispose();
    let joined = false;
    const closing = root.close().then(() => { joined = true; });
    try {
      await setImmediate();
      assert.equal(joined, false);
      assert.deepEqual(children, [[], []]);
    } finally { release.resolve(); await closing; }
    assert.deepEqual(children, [['acquired', 'released'], ['acquired', 'released']]);
    assert.deepEqual(root.requests, []);
    assert.deepEqual(root.events.map(e => e.type).sort(), ['agents:start', 'jobs:start']);
  });
