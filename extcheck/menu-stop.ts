import { contentText } from '@earendil-works/pi-ai';
import type { Scenario } from 'pi-extcheck';
import { latest } from './lib/turn.ts';

// A real terminal stop must reach the requester, both in wait() and after its turn.
let job = true, idle = false, step = 0, id = '';
export default {
  session: 0,
  model({ agent, messages }, t) {
    if (agent) return t.call('wait', {}, { mayFail: true });
    const last = latest(messages);
    if (++step === 1) return job
      ? t.call('job_run', { command: 'cat', stdin: true, label: 'Pending scan', notify: true })
      : t.call('agent_run', { subagent_type: 'general-purpose', prompt: 'Stand by', description: 'Pending review' });
    const data = JSON.parse(contentText(last.content));
    if (step === 2) {
      id = data.id;
      t.check(!!id, 'missing launch receipt');
      return idle ? 'Started.' : t.call('wait', {});
    }
    const expected = (row: any) => row?.stopReason === 'user' && (job
      ? row.state === 'finished' && row.reason === 'cancelled' && row.signal === 'SIGKILL' && row.exitCode === null
      : row.state === 'stopped' && row.partial);
    if (step === 3) {
      const message = idle ? data : data.message;
      t.check((idle ? last.role === 'user' : last.toolName === 'wait' && data.event === 'ready') &&
        message?.from === id && expected(message.completion), 'missing user stop in completion notice');
      return t.call('wait', { completionOf: id, timeout_ms: 0 });
    }
    if (step === 4) {
      const row = data.results?.[0];
      t.check(data.event === 'ready' && row?.id === id && expected(row), 'missing user stop in collected result');
      return t.call('wait', { timeout_ms: 0 });
    }
    t.check(step === 5 && data.event === 'timeout', 'duplicate stop notice');
    return `Verified ${idle ? 'idle' : 'active'} ${job ? 'job' : 'agent'}.`;
  },
  async run(t) {
    for (idle of [false, true]) for (job of [true, false]) {
      step = 0;
      const task = job ? 'job' : 'agent';
      const request = t.prompt(`Start a ${task}`);
      if (idle) await request;
      else await t.sees(/… Wait/);
      t.check(step === 2, 'expected a live task before Stop');
      if (job) {
        await t.press('\x1b[200~/jobs\x1b[201~\r', { shows: /› ▶ .*Pending scan/ });
        await t.press('enter', { shows: /x stop/ });
        await t.press('x', { shows: /Stop this command/ });
        await t.press('y', { shows: /Pending scan.*stopped/ });
        await t.press('escape', { shows: /0 live/ });
        await t.press('escape', { gone: /0 live/ });
      } else {
        const runs = /Runs +Profiles +Settings/;
        await t.press('\x1b[200~/agents\x1b[201~\r', { shows: runs });
        await t.press('enter', { shows: /› Conversation/ });
        await t.press('left', { shows: /› Stop/ });
        await t.press('enter', { shows: /Stop this run/ });
        await t.press('enter', { shows: runs });
        await t.press('escape', { gone: runs });
      }
      await t.sees(new RegExp(`Verified ${idle ? 'idle' : 'active'} ${task}`), { within: 5 });
      if (idle) await t.settle({ within: 5 });
      else await request;
      t.check(step === 5, 'expected one notice and a retained result');
    }
  },
} satisfies Scenario;
