import { deepStrictEqual } from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { contentText } from '@earendil-works/pi-ai';
import type { Scenario } from 'pi-extcheck';
import { latest } from './lib/turn.ts';

// Each caller holds its slot until the next level answers. Repeat the same
// assignment after /reload with a depth limit and a spare slot.
const task = (depth: number, subagent_type = 'orchestrator') =>
  ({ prompt: `Level ${depth}`, description: `Level ${depth}`, subagent_type, notify: false });
let limit: number | null = null, collected = 0;

export default {
  session: 0,
  files: () => ({
    'agent/subagents.json': JSON.stringify({ maxConcurrent: 3 }),
    'agent/agents/orchestrator.md': '---\ntools: read, bash\nallowed_subagents: [orchestrator]\n---\nCheck the assignment.',
    'agent/agents/other.md': '---\ntools: read\n---\nReview the assignment.',
  }),
  model({ agent, messages, tools }, t) {
    const last = latest(messages), text = contentText(last.content);
    const depth = agent ? Number(contentText(messages.find(m => m.role === 'user').content).slice(6)) : 0;
    if (last.role === 'user') {
      const launch = tools.find(tool => tool.name === 'agent_run');
      if (depth === limit) t.check(!launch, 'explicit depth limit ignored');
      else {
        t.check(launch, 'delegation missing below the limit');
        if (agent) t.check(!launch.description.includes('- other:'), 'profile roster escaped the allowlist');
      }
      return t.call('processes', {});
    }
    if (last.toolName === 'processes') {
      const pool = JSON.parse(text);
      deepStrictEqual([pool.depth, pool.maxDepth, pool.freeSlots, pool.slotLimit], [depth, limit, 3 - depth, 3]);
      if (depth === limit) return 'At limit';
      if (depth === 3) return t.call('bash', { command: 'printf checked' });
      if (depth === 2) return t.call('agent_run', task(3, 'other'), { mayFail: true });
      return t.call('agent_run', task(depth + 1));
    }
    if (last.toolName === 'bash') {
      t.check(text === 'checked', 'orchestrator could not use Bash');
      return t.call('agent_run', task(4), { mayFail: true });
    }
    if (last.toolName === 'stop') {
      t.check(false, 'nested launch escaped the pool');
      return 'Unexpected launch';
    }
    if (last.toolName === 'agent_run') {
      if (depth === 3) {
        // Cancel an unexpected acceptance before reporting it: the queued child would deadlock its callers.
        if (!last.isError) return t.call('stop', { id: JSON.parse(text).id });
        t.check(last.isError && text.includes('0 of 3 shared slots free. Nested launches do not queue.'), 'nested launch escaped the pool');
        return 'Full';
      }
      if (depth === 2 && messages.filter(m => m.toolName === 'agent_run').length === 1) {
        t.check(last.isError && text.includes('Nested agent not allowed: other'), 'profile allowlist not enforced');
        return t.call('agent_run', task(3));
      }
      const run = JSON.parse(text);
      deepStrictEqual([run.depth, run.maxDepth, run.freeSlots, run.slotLimit, run.state], [depth + 1, limit, 2 - depth, 3, 'running']);
      return t.call('wait', { completionOf: run.id });
    }
    const [row] = JSON.parse(text).results;
    t.check(row.state === 'completed' && row.result === (limit ? 'At limit' : 'Full'), 'missing nested answer');
    if (!agent) collected++;
    return row.result;
  },
  async run(t) {
    await t.prompt('Delegate');
    limit = 2;
    writeFileSync(`${t.home}/agent/subagents.json`, JSON.stringify({ maxConcurrent: 3, maxSubagentDepth: limit }));
    await t.prompt('/reload');
    await t.prompt('Delegate again');
    t.check(collected === 2, 'missing result before or after reload');
  },
} satisfies Scenario;
