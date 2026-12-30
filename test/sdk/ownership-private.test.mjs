import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { fauxAssistantMessage } from '@earendil-works/pi-ai';
import { call, launch, open, workspace } from './fixture.mjs';

// Only the provider and a late tool are synthetic. Exercise Pi's actual
// five-second stop deadline and the real owner/child execution loops.
for (const mode of ['cooperative', 'late', 'sibling', 'resume']) test(`accounting is not supervision: ${mode}`,
  { timeout: 20000 }, async t => {
    const entered = Promise.withResolvers(), release = Promise.withResolvers(), finish = Promise.withResolvers();
    const held = [0, 1, 2].map(() => Promise.withResolvers());
    let next = 0, middle, sibling, privateResult;
    function probe(pi) {
      pi.registerTool({ name: 'hold', label: 'Hold', description: 'Hold', parameters: { type: 'object', properties: {} },
        async execute(_, args, signal) {
          entered.resolve();
          await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
          if (mode !== 'cooperative') await release.promise;
          return { content: [], details: {}, usage: { input: 7, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 7,
            cost: { input: 7, output: 0, cacheRead: 0, cacheWrite: 0, total: 7 } } };
        },
      });
    }
    const root = await open(t, {
      cwd: workspace(), settings: { reportUsage: true, maxSubagentDepth: 3, maxConcurrent: 3 },
      profiles: { lead: { allowedSubagents: ['middle', 'sibling'] }, middle: { allowedSubagents: ['leaf'] },
        leaf: {}, sibling: {}, holder: {} }, childExtensions: [probe],
      async respond({ stage, results, messages }) {
        switch (stage) {
          case 'leaf': return call('hold', {});
          case 'middle':
            if (!results.agent_run) return call('agent_run', launch('leaf'));
            if (!results.stop) {
              await entered.promise;
              return call('stop', { id: JSON.parse(results.agent_run).id });
            }
            return 'private answer';
          case 'lead':
            if (messages.some(m => m.role === 'user' && JSON.stringify(m.content).includes('resume task'))) return 'resumed';
            if (!results.agent_run) return call('agent_run', launch('middle'));
            if (!results.wait) {
              middle = JSON.parse(results.agent_run).id;
              return call('wait', { completionOf: middle });
            }
            privateResult = JSON.parse(results.wait).results[0];
            if (mode === 'sibling') {
              if (JSON.parse(results.agent_run).id === middle) return call('agent_run', launch('sibling'));
              sibling = JSON.parse(results.agent_run).id;
            }
            return fauxAssistantMessage([], { stopReason: 'error', errorMessage: 'invalid request' });
          case 'sibling': return finish.promise;
          case 'holder': return held[next++].promise;
          default: throw Error(`Unexpected ${stage}`);
        }
      },
    });
    const { session } = root;
    const run = async (name, args) => (await session.getToolDefinition(name).execute('test', args,
      undefined, undefined, session.extensionRunner.createToolContext('test'))).structuredContent;
    const read = async (id, timeout_ms = 10000) => (await run('wait', { completionOf: id, timeout_ms })).results[0];
    const charges = () => session.sessionManager.getBranch().filter(e => e.type === 'usage');
    const canRead = async id => { try { return (await read(id, 0)).result; } catch (e) { assert.match(e.message, /uncontrolled/); } };
    try {
      const { id } = await run('agent_run', launch('lead'));
      const failed = await read(id);
      assert.equal(failed.state, 'error');
      assert.equal(privateResult.state, 'completed');
      assert.equal(privateResult.result, 'private answer');
      assert.equal(!!privateResult.settling, mode !== 'cooperative');
      const before = await canRead(middle);
      const list = readFileSync((await run('processes', {})).path, 'utf8');
      await assert.rejects(run('history', { id: middle }), /unavailable/);
      if (sibling) {
        assert.equal((await read(sibling, 0)).state, 'running');
        for (let i = 0; i < 2; i++) await run('agent_run', launch('holder'));
        await assert.rejects(run('agent_run', launch('lead', { resume: id, prompt: 'resume task' })), /No free slot/);
        finish.resolve('real survivor');
        assert.equal((await read(sibling)).result, 'real survivor');
      }
      const count = (await read(id)).runningChildren;
      let resumed;
      if (mode === 'resume') {
        for (const _ of held) await run('agent_run', launch('holder'));
        const receipt = await run('agent_run', launch('lead', { resume: id, prompt: 'resume task' }));
        assert.equal(receipt.state, 'queued');
        held[0].resolve('done');
        resumed = await read(id);
        assert.equal(resumed.result, 'resumed');
        assert.equal(resumed.settling, true);
      }
      const initial = resumed ?? await read(id);
      release.resolve();
      if (mode !== 'cooperative') await t.waitFor(async () => {
        assert.equal((await read(id)).usage.totalTokens, initial.usage.totalTokens + 7);
      });
      const after = await canRead(middle);
      assert.equal(charges().reduce((n, e) => n + e.usage.cost.total, 0), 7);
      const saved = () => session.sessionManager.getBranch().findLast(e => e.customType === 'subagents:record' && e.data.id === id).data;
      if (mode === 'resume') await t.waitFor(() => {
        assert.equal(saved().invocation, 2);
        assert.equal(saved().usage.totalTokens, initial.usage.totalTokens + 7);
      });
      assert.equal(before, undefined);
      assert.equal(after, undefined);
      assert.ok(!list.includes(middle));
      assert.equal(failed.runningChildren ?? 0, sibling ? 1 : 0);
      assert.equal(count ?? 0, 0);
    } finally { release.resolve(); finish.resolve('cleanup'); for (const h of held) h.resolve('cleanup'); }
  });
