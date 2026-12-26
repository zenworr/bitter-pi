import { contentText } from '@earendil-works/pi-ai';
import type { Scenario } from 'pi-extcheck';
import { latest } from './lib/turn.ts';

let root = '';
export default {
  session: 0,
  pi: { extensions: ['builtin:codemode'], settings: { defaultTools: ['+codemode'] } },
  async model({ agent, turn, messages, sessionId }, t) {
    const last = latest(messages), text = contentText(last.content);
    if (agent) {
      if (turn === 1) {
        await t.until('waiting');
        return t.call('send', { to: root, input: 'Private interim reply' });
      }
      if (turn === 2) {
        await t.until('idle');
        return t.call('send', { to: root, input: 'Found two gaps' });
      }
      await t.until('finish');
      return 'Full report. '.repeat(400);
    }
    root = sessionId;
    if (turn === 1) return t.call('agent_run', {
      subagent_type: 'general-purpose', name: 'Backend', description: 'Review', prompt: 'Check the API',
    });
    if (turn === 2) return t.call('wait', { messageFrom: JSON.parse(text).id });
    if (turn === 3) {
      t.check(JSON.parse(text).message.input === 'Private interim reply', 'missing direct reply');
      return 'Read first reply';
    }
    if (turn === 4) {
      t.check(JSON.parse(text).input === 'Found two gaps', 'missing automatic reply');
      return 'Read second reply';
    }
    if (turn === 5) {
      t.check(JSON.parse(text).completion.truncated, 'expected a shortened agent notice');
      return 'Review finished';
    }
    // Keep both notices queued in one tool call without collecting the results.
    if (turn === 6) return t.call('codemode', { code: `
      await tools.job_run({ label: 'Build', command: "printf '%05000d' 1", notify: true });
      await tools.job_run({ label: 'Integration tests', command: 'exit 2', notify: true });
      for (let i = 0; i < 100; i++) {
        const { path } = await tools.processes();
        const rows = (await tools.read({ path })).trim().split('\\n').map(JSON.parse);
        if (rows.filter(r => r.notice === 'pending').length === 2) return 'Both finished';
      }
      throw Error('Missing completion notices');` });
    if (turn === 7) {
      const notices = text.split('\n').map(line => JSON.parse(line));
      t.check(notices.length === 2 && notices.some(n => n.completion.truncated), 'missing grouped job notices');
      return t.call('wait', { completionOf: notices.map(n => n.from) });
    }
    t.check(turn === 8 && JSON.parse(text).results.some(r => r.exitCode === 2), 'lost the failed check');
    return 'Collected checks';
  },
  async run(t) {
    await t.resize({ rows: 60, columns: 100 });
    const request = t.prompt('Ask for a review');
    await t.sees(/… Wait/);
    t.signal('waiting');
    await request;
    const direct = (await t.screen()).text;
    t.check(direct.includes('↳ From Backend') && !direct.includes('Private interim reply'), 'wrong direct message heading or preview');
    t.signal('idle');
    await t.settle({ within: 5 });
    t.check((await t.screen()).text.includes('↳ From Backend: Found two gaps'), 'wrong automatic message heading or preview');
    t.signal('finish');
    await t.settle({ within: 5 });
    t.check((await t.screen()).text.includes('Answer omitted · see /agents'), 'missing agent inspector');
    await t.prompt('Run the checks');
    const grouped = (await t.screen()).text;
    t.check(grouped.includes('2 messages · Integration tests failed (exit 2)'), 'missing failed check in notification');
    t.check(grouped.includes('2/2 finished · Integration tests failed (exit 2)'), 'missing failed check in wait');
    await t.resize({ columns: 44 });
    await t.sees(/2 messages · 1 with errors/);
    await t.sees(/2\/2 finished · 1 with errors/);
    await t.resize({ columns: 150, rows: 90 });
    await t.press('ctrl+o', { shows: /Integration tests · exit 2/ });
    t.check((await t.screen()).text.includes('Output shortened · see /jobs'), 'missing job inspector');
  },
} satisfies Scenario;
