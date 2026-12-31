import { latest } from './lib/turn.ts';
import { readFileSync } from 'node:fs';
import { contentText } from '@earendil-works/pi-ai';
import type { Scenario } from 'pi-extcheck';

const answer = 'Original worker report', revised = 'Later worker report';
let id = '', opened = 0;

export default {
  session: 0,
  pi: { extensions: ['lib/saved-agent.ts', 'lib/visit.ts'] },
  model({ agent, messages }, t) {
    const last = latest(messages), text = contentText(last.content);
    if (agent) return t.reply(text === 'Revise' ? revised : answer, { usage: { input: 223, output: 12 } });
    if (last.role === 'user') {
      if (text === 'Revise') return t.call('agent_run', { resume: id, prompt: text, description: text, notify: false });
      if (id) return t.call('history', { id });
      return t.call('agent_run', { subagent_type: 'general-purpose', prompt: 'Review', description: 'Review', notify: false });
    }
    t.check(!last.isError, 'worker transcript unavailable');
    const data = JSON.parse(text);
    if (last.toolName === 'agent_run') {
      id = data.id;
      return t.call('wait', { completionOf: id });
    }
    if (last.toolName === 'wait') {
      const [row] = data.results;
      const first = row.invocation === 1;
      t.check(row.state === 'completed' && !row.error && !row.partial && row.result === (first ? answer : revised), 'usage warning spoiled the answer');
      return first ? 'Collected' : 'Revised';
    }
    const transcript = readFileSync(data.path, 'utf8');
    t.check(transcript.includes(answer), 'lost the original report');
    t.check(!transcript.includes(revised) && !transcript.includes('Revise'), 'exposed the later continuation');
    opened++;
    return 'Verified';
  },
  async run(t) {
    await t.prompt('Delegate');
    await t.sees(/uncertain cost write/);
    const entries = readFileSync(t.session, 'utf8').trim().split('\n').map(line => JSON.parse(line));
    t.check(entries.filter(e => e.type === 'usage' && e.kind === 'subagent').length === 1, 'charge missing or duplicated');
    await t.prompt('Revise');
    await t.sees(/Revised/);
    await t.prompt('/visit Collected');
    await t.prompt('Read the worker transcript');
    const sessions = new Set([t.session]);
    for (let i = 0; i < 2; i++) {
      await t.prompt('/fork-at-tip');
      sessions.add(t.session);
      await t.prompt('Read the worker transcript');
    }
    t.check(sessions.size === 3 && opened === 3, 'expected the original transcript before and after both forks');
  },
} satisfies Scenario;
