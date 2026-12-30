import { latest } from './lib/turn.ts';
import { deepStrictEqual } from 'node:assert/strict';
import { contentText } from '@earendil-works/pi-ai';
import type { Scenario } from 'pi-extcheck';

// Keep one slot occupied until the queued worker actually starts. Only the
// lead can free the second slot, so queuing its nested launch would deadlock.
const task = (prompt: string) => ({ prompt, description: prompt, subagent_type: 'lead', notify: false });
const builtins = ['read', 'bash', 'edit', 'write'];
let blocker = '', lead = '', session = '', queued = '', checked = false;

export default {
  session: 0,
  files: () => ({
    'agent/subagents.json': JSON.stringify({ maxConcurrent: 2, maxSubagentDepth: 2 }),
    'agent/agents/lead.md': '---\nallowed_subagents: [lead]\n---\nReview the assignment.',
  }),
  pi: { extensions: ['builtin:codemode'], settings: { defaultTools: ['+codemode'] }, models: [{ id: 'bench' }, { id: 'second' }] },
  async model({ agent, messages, model, sessionId, systemPrompt, tools, turn }, t) {
    const last = latest(messages), text = contentText(last.content);
    const reading = messages.map(m => contentText(m.content)).findLast(s => s.startsWith('[Pi] ctx '));
    if (agent) {
      t.check(systemPrompt.includes('Review the assignment.') && !systemPrompt.includes('You decide how to organize') &&
        systemPrompt.includes('tools +18k/2m18s') && systemPrompt.includes('Compaction summarizes'), 'missing context facts in the worker profile');
      if (text === 'Hold') {
        await t.until('dequeued');
        return 'Released';
      }
      if (last.toolName === 'agent_run') {
        t.check(reading?.includes(' • running 1 job, 1 agent (+1 queued) • '), 'worker counted itself or lost a peer');
        t.check(last.isError && text.includes('0 of 2 shared slots free. Nested launches do not queue. No agent started.'),
          'nested launch did not explain saturation');
        return 'No helper';
      }
      const notes = messages.map(m => contentText(m.content)).filter(s => s.startsWith('[Pi] Depth '));
      if (text === 'Resume') {
        t.check(sessionId === session && model.id === 'second' && messages.some(m => m.role === 'assistant' && contentText(m.content) === 'No helper'),
          'warm resume lost the model switch or prior answer');
        t.check(notes.length === 2 && notes[1].includes('invocation 2 start, 1 of 2 shared slots were free'), 'stale warm capacity');
        return 'Switched';
      }
      t.check(notes.length === 1 && notes[0].includes('Depth 1 of 2. At invocation 1 start, 0 of 2 shared slots were free'), 'wrong child capacity');
      if (text === 'Queued') {
        t.signal('dequeued');
        return 'Ran from queue';
      }
      t.check(text === 'Lead' && model.id === 'bench', 'unexpected delegate');
      session = sessionId;
      await t.until('full');
      return t.call('agent_run', task('Helper'), { mayFail: true });
    }
    if (turn === 1) {
      t.check(systemPrompt.includes('jobs and other agents on this branch'), 'missing work legend');
      const launch = tools.find(tool => tool.name === 'agent_run');
      t.check(launch && !('max_minutes' in launch.parameters.properties), 'obsolete agent timer');
      return t.call('agent_run', task('Hold'));
    }
    const result = JSON.parse(last.content.at(-1).text);
    if (turn <= 4) {
      const { id, ...receipt } = result;
      deepStrictEqual(receipt, { invocation: 1, state: turn === 4 ? 'queued' : 'running', freeSlots: turn === 2 ? 1 : 0,
        slotLimit: 2, depth: 1, maxDepth: 2, builtins }, 'wrong launch capacity or queue state');
      if (turn === 2) { blocker = id; return t.call('agent_run', task('Lead')); }
      if (turn === 3) { lead = id; return t.call('agent_run', task('Queued')); }
      t.check(reading?.includes(' • running 2 agents (+1 queued) • '), 'queued work not distinguished in the reading');
      queued = id;
      return [t.call('job_run', { command: 'cat', stdin: true, timeoutSeconds: 12 }), t.call('processes', {})];
    }
    if (turn === 5) {
      t.check(result.depth === 0 && result.maxDepth === 2 && result.freeSlots === 0 && result.slotLimit === 2, 'pool should be full');
      t.check(reading?.includes(' • running 1 job, 2 agents (+1 queued) • '), 'missing mixed jobs and agents at turn end');
      t.signal('full');
      return t.call('wait', { completionOf: [blocker, lead, queued] });
    }
    if (turn === 6) {
      deepStrictEqual(result.results.map(r => r.result), ['Released', 'No helper', 'Ran from queue']);
      t.check(reading?.includes(' • running 1 job • '), 'finished agents still counted');
      const job = JSON.parse(contentText(messages.find(m => m.role === 'toolResult' && m.toolName === 'job_run')!.content)).id;
      return t.call('codemode', { code: `
        const job = ${JSON.stringify(job)};
        await tools.send({ to: job, input: null });
        await tools.wait({ completionOf: job });
        const { freeSlots, depth } = await tools.processes({});
        const run = await tools.agent_run({ resume: ${JSON.stringify(lead)}, model: 'faux/second', prompt: 'Resume', description: 'Again', notify: false });
        const { results: [row] } = await tools.wait({ completionOf: run.id });
        return [freeSlots, depth, run, row.result];` });
    }
    deepStrictEqual(result, [2, 0, { id: lead, invocation: 2, state: 'running', freeSlots: 1, slotLimit: 2, depth: 1, maxDepth: 2, builtins }, 'Switched'],
      'wrong free count, receipt or result after warm switch');
    t.check(reading && !/running|queued/.test(reading), 'finished work still in the latest reading');
    checked = true;
    return 'Collected';
  },
  async run(t) {
    await t.prompt('Fill the pool');
    t.check(checked, 'warm resume not collected');
  },
} satisfies Scenario;
