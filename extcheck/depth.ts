import { deepStrictEqual } from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { contentText } from '@earendil-works/pi-ai';
import type { Scenario } from 'pi-extcheck';
import { latest } from './lib/turn.ts';

// Each caller holds its slot until the next level answers. Repeat the same
// assignment after /reload with a depth limit and a spare slot.
const roles = ['lead', 'reviewer', 'orchestrator'];
const task = (depth: number, subagent_type = roles[depth - 1] ?? 'orchestrator') =>
  ({ prompt: `Level ${depth}`, description: `Level ${depth}`, subagent_type, notify: false });
let limit: number | null = null, collected = 0;

export default {
  session: 0,
  pi: { contextFiles: true, trust: 'allow' },
  files: () => ({
    'agent/subagents.json': JSON.stringify({ maxConcurrent: 3 }),
    'project/AGENTS.md': 'Example: <active_agent name="sample"/>',
    // A reviewer inherits read from the lead; the orchestrator explicitly requests Bash as well.
    ...Object.fromEntries(roles.map((name, i) => [`agent/agents/${name}.md`,
      `---\nprompt_mode: append\n${['tools: read\n', '', 'tools: read, bash\n'][i]}allowed_subagents: [${roles[i + 1] ?? name}]\n---\nPolicy for ${name}.`])),
    'agent/agents/other.md': '---\ntools: read\n---\nReview the assignment.',
  }),
  model({ agent, messages, tools, systemPrompt }, t) {
    const last = latest(messages), text = contentText(last.content);
    const depth = agent ? Number(contentText(messages.find(m => m.role === 'user').content).slice(6)) : 0;
    if (last.role === 'user') {
      if (agent) {
        const identities = systemPrompt.match(/^<active_agent .*?\/>$/gm);
        t.check(identities?.length === 1 && identities[0] === `<active_agent name="${roles[depth - 1]}"/>`, 'wrong active agent identity');
        for (const marker of ['Example: <active_agent name="sample"/>', '# Environment', 'Your final answer is returned'])
          t.check(systemPrompt.split(marker).length === 2, `expected ${marker} once`);
        deepStrictEqual(systemPrompt.match(/Policy for \w+\./g), roles.slice(0, depth).map(name => `Policy for ${name}.`));
        const expected = depth === 3 ? ['bash', 'read'] : ['read'];
        const builtins = tools.map(tool => tool.name).filter(name => ['bash', 'edit', 'find', 'grep', 'ls', 'read', 'write'].includes(name));
        deepStrictEqual(builtins.sort(), expected, `wrong built-ins for ${roles[depth - 1]}: ${builtins}`);
      }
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
