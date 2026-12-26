import { latest } from './lib/turn.ts';
import { deepStrictEqual } from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { contentText } from '@earendil-works/pi-ai';
import type { Scenario } from 'pi-extcheck';

// A consumer follows three bursts. Match the notifications to the actual
// receipts, including starts and ends that arrived out of launch order.
const rounds = 3;
let root = '';
const receipts: string[][] = [];
const burst = (jobs: number, agents: number) => `
  const started = await Promise.all([
    ...Array.from({ length: ${jobs} }, (_, i) => tools.job_run({ command: 'printf job-' + i })),
    ...Array.from({ length: ${agents} }, (_, i) => tools.agent_run({
      subagent_type: 'general-purpose', prompt: 'Check ' + i, description: 'Check', notify: false })),
  ]);
  const ids = started.map(task => task.id);
  const { event, results } = await tools.wait({ completionOf: ids });
  if (event !== 'ready' || results.length !== ids.length) throw Error('missing results');
  results.forEach((row, i) => {
    const ok = i < ${jobs} ? row.exitCode === 0 && row.output === 'job-' + i
      : row.state === 'completed' && row.result === 'Checked ' + (i - ${jobs});
    if (!ok || row.id !== ids[i]) throw Error('wrong result ' + i);
  });
  for (let i = 0; i < ${jobs}; i++) {
    if ((await tools.store_keys({})).length !== 0) throw Error('unexpected listing');
  }
  return 'receipts:' + ids.join(',');`;

export default {
  sizes: [20, 60],
  grows: 'the number of jobs and store listings per burst, with a tenth as many subagents',
  session: 0,
  timeout: 240,
  pi: {
    settings: { defaultTools: ['+codemode'] },
    extensions: ['builtin:codemode', '../test/events/consumer.ts'],
    env: { BITTER_EVENTS_FILE: '$PROJECT/events.jsonl' },
  },
  limits: {
    'longest burst ms': { max: 2500, why: 'allow cold startup and a slower runner for 60 jobs, six agents and 60 listings' },
    'ms per job': { max: 25, why: 'complete at least 40 jobs per second including subagents, listings and replies' },
    'typing during bursts': { ms: 32, growthMs: 16, worstMs: 1000, why: 'allow two frames while launching processes together' },
    'typing afterwards': { ms: 16, growthMs: 8, worstMs: 250, why: 'no processes or deliveries remain' },
    'job snapshots per job': { max: 6, why: 'launch, exit, cleanup and collection each change the status, with room for how they coincide' },
  },
  model({ agent, messages, sessionId }, t) {
    const last = latest(messages), text = contentText(last.content);
    if (agent) return text.replace('Check ', 'Checked ');
    root = sessionId;
    if (last.role === 'user') return t.call('codemode', { code: burst(t.size, t.size / 10) });
    t.check(!last.isError && text.includes('receipts:'), 'the burst finished');
    receipts.push(text.split('receipts:').at(-1)!.trim().split(','));
    return 'Done';
  },
  async run(t) {
    let offset = 0, snapshots = 0;
    const seen = new Set<string>();
    const elapsed: number[] = [];
    await t.typing('typing during bursts', async () => {
      for (let i = 0; i < rounds; i++) {
        const start = performance.now();
        await t.prompt('Burst');
        elapsed.push(performance.now() - start);
        t.check(receipts.length === i + 1 && receipts[i].length === t.size + t.size / 10, 'one receipt per task');
        const lines = readFileSync(`${t.project}/events.jsonl`, 'utf8').trim().split('\n');
        const pending = new Set(receipts[i]), live = new Set<string>();
        const jobs = new Set(receipts[i].slice(0, t.size));
        let listings = 0, decisions = 0, agents = 0, drained = 0, idle = 0, settled;
        for (const line of lines.slice(offset)) {
          const { event, data } = JSON.parse(line);
          t.check(data.sessionId === root, 'only this session');
          if (event === 'bitter-pi:jobs:changed') { snapshots++; settled = data; continue; }
          if (event === 'bitter-pi:agents:idle') {
            t.check(!agents && ++idle === drained, 'premature or repeated idle');
            continue;
          }
          if (event === 'bitter-pi:store:listed') { listings++; deepStrictEqual(data.count, 0); continue; }
          if (event === 'bitter-pi:system:prepared') { decisions++; deepStrictEqual(data.policy, 'apply'); continue; }
          const { id } = data, job = jobs.has(id);
          const kind = job ? 'jobs' : 'agents';
          t.check(data.parentId === root, 'wrong parent');
          if (job) deepStrictEqual(data.kind, 'bash');
          else deepStrictEqual(data.invocation, 1);
          if (event === `bitter-pi:${kind}:start`) {
            t.check(!seen.has(id) && pending.delete(id), 'duplicate or unrequested start');
            if (!job) {
              agents++;
              t.check(['queued', 'running'].includes(data.state), 'invalid start state');
            }
            seen.add(id);
            live.add(id);
          } else {
            t.check(event === `bitter-pi:${kind}:end` && live.delete(id), 'unexpected or repeated end');
            if (job) deepStrictEqual([data.reason, data.exitCode, data.signal], ['exit', 0, null]);
            else {
              deepStrictEqual(data.state, 'completed');
              if (--agents === 0) drained++;
            }
          }
        }
        offset = lines.length;
        deepStrictEqual([pending.size, live.size, listings, decisions, idle], [0, 0, t.size, Number(i === 0), drained], 'burst event counts');
        deepStrictEqual(settled, { sessionId: root, running: false, busy: false, visibleCount: 0 }, 'last job snapshot');
      }
    });
    t.check(seen.size === rounds * (t.size + t.size / 10), 'one start and end per task');
    t.value('job snapshots per job', snapshots / (rounds * t.size));
    t.value('longest burst ms', Math.max(...elapsed));
    t.value('ms per job', elapsed.reduce((sum, ms) => sum + ms, 0) / (rounds * t.size));
    await t.typing('typing afterwards', () => t.sleep(1500));
  },
} satisfies Scenario;
