import { contentText } from '@earendil-works/pi-ai';
import type { Scenario } from 'pi-extcheck';
import { latest } from './lib/turn.ts';

// The job cannot finish until the correction reaches the model and it sends
// the new input. A queued correction alone cannot satisfy this check.
const headings = {
  completionOf: /… Waiting for Fixture test to finish/,
  messageFrom: /… Waiting to hear from Fixture test/,
  timed: /… Waiting for a message or completion · \d+s left/,
  any: /… Waiting for the first of 2/,
  all: /… Waiting for all 2/,
};
let kind = '', ids: string[] = [], step = 0;
const correction = () => `Use the small fixture for ${kind}`;
export default {
  session: 0,
  model({ messages }, t) {
    const last = latest(messages);
    const grouped = kind === 'any' || kind === 'all';
    if (++step === 1) return (grouped ? ['Build', 'Test'] : ['Fixture test']).map(label => t.call('job_run', {
      command: 'read -r fixture && printf "tested %s" "$fixture"', stdin: true, label, timeoutSeconds: 12,
    }));
    if (step === 2) {
      ids = messages.filter(m => m.role === 'toolResult' && m.toolName === 'job_run').slice(grouped ? -2 : -1)
        .map(m => JSON.parse(contentText(m.content)).id);
      const args = grouped ? { completionOf: ids, mode: kind } : kind === 'timed' ? { timeout_ms: 10000 } : { [kind]: ids[0] };
      return t.call('wait', args, { mayFail: true });
    }
    if (step === 3) {
      const wait = messages.findLast(m => m.role === 'toolResult');
      t.check(wait.toolName === 'wait' && wait.isError && /interrupted by user steering/.test(contentText(wait.content)) &&
        last.role === 'user' && contentText(last.content) === correction(), `${kind}: expected the correction during the wait`);
      return ids.map(to => t.call('send', { to, input: 'small\n' }));
    }
    if (step === 4) return t.call('wait', { completionOf: ids });
    const { results } = JSON.parse(contentText(last.content));
    t.check(step === 5 && ids.every((id, i) => results[i].id === id && results[i].exitCode === 0 &&
      results[i].output === 'tested small'), 'lost work after steering');
    t.check(messages.filter(m => m.role === 'user' && contentText(m.content) === correction()).length === 1, 'duplicate instruction');
    return `Tested ${kind}`;
  },
  async run(t) {
    for (const [mode, heading] of Object.entries(headings)) {
      kind = mode;
      step = 0;
      const request = t.prompt(`Test the large fixture (${kind})`);
      await t.sees(heading, { within: 4 });
      await t.press(`\x1b[200~${correction()}\x1b[201~\r`, { shows: new RegExp(`Tested ${kind}`), within: 4 });
      await request;
      t.check((await t.screen()).text.includes('Your input interrupted the wait'), 'missing wait interruption receipt');
      t.check(step === 5, 'expected exactly one correction and collection');
    }
  },
} satisfies Scenario;
