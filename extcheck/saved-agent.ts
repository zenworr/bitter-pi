import { latest } from './lib/turn.ts';
import { readFileSync } from 'node:fs';
import { contentText } from '@earendil-works/pi-ai';
import type { Scenario } from 'pi-extcheck';

const answer = 'Original worker report';
let id = '', opened = 0;

export default {
  session: 0,
  pi: { extensions: ['lib/saved-agent.ts'] },
  model({ agent, messages }, t) {
    if (agent) return t.reply(answer, { usage: { input: 223, output: 12 } });
    const last = latest(messages);
    if (last.role === 'user') return id ? t.call('history', { id })
      : t.call('agent_run', { subagent_type: 'general-purpose', prompt: 'Review', description: 'Review', notify: false });
    t.check(!last.isError, 'worker transcript unavailable');
    const data = JSON.parse(contentText(last.content));
    if (last.toolName === 'agent_run') {
      id = data.id;
      return t.call('wait', { completionOf: id });
    }
    if (last.toolName === 'wait') {
      const [row] = data.results;
      t.check(row.state === 'completed' && !row.error && !row.partial && row.result === answer, 'usage warning spoiled the answer');
      return 'Collected';
    }
    t.check(readFileSync(data.path, 'utf8').includes(answer), 'lost the original report');
    opened++;
    return 'Verified';
  },
  async run(t) {
    await t.prompt('Delegate');
    await t.sees(/uncertain cost write/);
    const entries = readFileSync(t.session, 'utf8').trim().split('\n').map(line => JSON.parse(line));
    t.check(entries.filter(e => e.type === 'usage' && e.kind === 'subagent').length === 1, 'charge missing or duplicated');
    const sessions = new Set([t.session]);
    for (let i = 0; i < 2; i++) {
      await t.prompt('/fork-at-tip');
      sessions.add(t.session);
      await t.prompt('Read the worker transcript');
    }
    t.check(sessions.size === 3 && opened === 2, 'expected a readable transcript after both forks');
  },
} satisfies Scenario;
