import { latest } from './lib/turn.ts';
import { deepStrictEqual } from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { contentText } from '@earendil-works/pi-ai';
import type { Scenario } from 'pi-extcheck';

let root = '', lead = '', leaf = '', resumed = false, delivered = 0;
const task = (prompt: string) => ({ prompt, description: prompt, subagent_type: 'general-purpose', notify: false });

export default {
  session: 0,
  pi: { extensions: ['lib/lifecycle.ts'] },
  async model({ agent, messages, sessionId }, t) {
    const last = latest(messages), text = contentText(last.content);
    if (!agent) root = sessionId;
    if (!agent && resumed && text.startsWith('{') && last.role === 'user') {
      const { from, invocation, completion } = JSON.parse(text);
      deepStrictEqual([from, invocation, completion.state], [lead, 2, 'error']);
      delivered++;
      return 'Failure received';
    }
    if (last.role === 'user') {
      if (agent) {
        if (text === 'Review') {
          t.check(/Depth 1\..*9 of 10 shared slots/.test(contentText(messages.at(-1).content)), 'missing capacity when the lead starts');
          return t.call('agent_run', task('Inspect'));
        }
        if (text === 'Inspect') return 'Checked';
        await t.until('fail');
        return t.fail('Private failure');
      }
      return t.call('agent_run', resumed
        ? { resume: lead, prompt: 'Recheck', description: 'Second pass', notify: true }
        : task('Review'));
    }
    const result = JSON.parse(text);
    if (last.toolName === 'agent_run') {
      const depth = agent ? 2 : 1;
      deepStrictEqual(result, { id: resumed ? lead : result.id, invocation: resumed ? 2 : 1, state: 'running',
        freeSlots: 10 - depth, slotLimit: 10, depth, maxDepth: null, builtins: ['read', 'bash', 'edit', 'write'] });
      if (agent) leaf = result.id;
      else if (!resumed) lead = result.id;
      else return 'Waiting for the review';
      return t.call('wait', { completionOf: result.id });
    }
    const [row] = result.results;
    t.check(row.state === 'completed', 'wrong outcome');
    return 'Collected';
  },
  async run(t) {
    await t.prompt('Delegate');
    t.check(!!lead && !!leaf && leaf !== lead, 'two real delegates');
    await t.prompt('/reload');
    resumed = true;
    await t.prompt('Resume');
    t.signal('fail');
    await t.settle({ within: 5 });
    t.check(delivered === 1, 'one failure notice after reload');
    const file = `${t.project}/lifecycle.jsonl`;
    if (!existsSync(file)) return t.check(false, 'no agent lifecycle events');
    const events = readFileSync(file, 'utf8').trim().split('\n').map(line => JSON.parse(line));
    const parent = { sessionId: root, id: lead, invocation: 1, parentId: root };
    const child = { sessionId: root, id: leaf, invocation: 1, parentId: lead, parentInvocation: 1 };
    const next = { ...parent, invocation: 2 };
    const working = { busy: true, running: true }, done = { busy: false, running: false };
    const pending = { busy: true, running: false };
    const idle = { phase: 'idle', data: { sessionId: root }, status: done };
    deepStrictEqual(events, [
      { phase: 'start', data: { ...parent, state: 'running' }, status: working },
      { phase: 'start', data: { ...child, state: 'running' }, status: working },
      { phase: 'end', data: { ...child, state: 'completed' }, status: working },
      { phase: 'end', data: { ...parent, state: 'completed' }, status: done }, idle,
      { phase: 'start', data: { ...next, state: 'running' }, status: working },
      { phase: 'end', data: { ...next, state: 'error' }, status: pending },
      { ...idle, status: pending }, idle,
    ]);
  },
} satisfies Scenario;
