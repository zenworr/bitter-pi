import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { contentText } from '@earendil-works/pi-ai';
import type { Scenario } from 'pi-extcheck';
import { latest } from './lib/turn.ts';

let worker = '';
const checked: string[] = [];

export default {
  pi: { extensions: ['builtin:codemode'], settings: { defaultTools: ['+codemode'] } },
  files: () => ({
    'agent/subagents.json': JSON.stringify({ rememberAgents: false }),
    'project/target': 'b.md', 'project/b.md': 'old', 'project/c.md': 'old and old',
  }),
  model({ agent, messages, tools }, t) {
    const last = latest(messages);
    if (last.role === 'user') {
      if (agent) {
        t.check(!JSON.stringify(messages).includes('Check the target and delegate'), 'shared transcript copied into worker prompt');
        return t.call('history', { id: 'parent' });
      }
      const sharing = tools.find(tool => tool.name === 'agent_run')?.parameters.properties.inherit_context.description;
      t.check(/default false.*isolated=false:.*snapshot via history.*isolated=true:.*into the prompt/is.test(sharing), 'caller cannot distinguish optional history access from inline context');
      return t.call('codemode', { code: `await tools.read({ path: 'target' }); return 'Checked';` });
    }
    assert(!last.isError, `failed ${last.toolName}`);
    if (last.toolName === 'codemode') {
      t.check(!contentText(last.content).includes('b.md'), 'script output already revealed the computed target');
      return agent ? 'Attempted' : t.call('history', {});
    }
    const data = JSON.parse(contentText(last.content));
    if (last.toolName === 'agent_run') {
      worker = data.id;
      return t.call('wait', { completionOf: worker });
    }
    if (last.toolName === 'wait') {
      t.check(data.results[0].result === 'Attempted', 'worker did not finish');
      return t.call('history', { id: worker });
    }
    const rows = readFileSync(data.path, 'utf8').trimEnd().split('\n').map(line => JSON.parse(line));
    const result = rows.find(row => row.role === 'toolResult' && row.tool === 'codemode');
    const nested = result?.nestedCalls;
    if (agent || !worker) {
      assert(nested?.complete === true && nested.calls.length === 1 && nested.calls[0].name === 'read' &&
        nested.calls[0].arguments.path === 'target' && nested.calls[0].status === 'ok', 'missing parent nested read');
      checked.push(agent ? 'snapshot' : 'branch');
      if (!agent) return t.call('agent_run', {
        subagent_type: 'general-purpose', description: 'Edit', prompt: 'Update links', inherit_context: true, notify: false,
      });
      return t.call('codemode', { code: `
        const path = await tools.read({ path: 'target' });
        await tools.write({ path: 'scratch', content: 'x'.repeat(9000) });
        const edits = [{ oldText: 'old', newText: 'new' }];
        await tools.edit({ path, edits });
        try { await tools.edit({ path: 'c.md', edits }); } catch {}
        return 'Attempted';` });
    }
    assert(nested?.complete === false && nested.calls.length === 4, 'worker record must signal omitted arguments');
    const [, write, ok, failed] = nested.calls;
    t.check(write.argumentsBytes > 9000 && !('arguments' in write), 'lost the omitted argument size');
    t.check(ok.name === 'edit' && ok.arguments.path === 'b.md' && ok.status === 'ok' &&
      failed.name === 'edit' && failed.arguments.path === 'c.md' && failed.status === 'error' && failed.error,
      'worker transcript lost which edit succeeded');
    checked.push('worker');
    return 'Verified';
  },
  async run(t) {
    await t.prompt('Check the target and delegate');
    t.check(checked.join() === 'branch,snapshot,worker', 'missing transcript');
    t.check(readFileSync(`${t.project}/b.md`, 'utf8') === 'new' && readFileSync(`${t.project}/c.md`, 'utf8') === 'old and old',
      'edit outcomes did not match history');
  },
} satisfies Scenario;
