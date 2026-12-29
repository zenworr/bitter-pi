import { contentText } from '@earendil-works/pi-ai';
import type { Scenario } from 'pi-extcheck';
import { latest } from './lib/turn.ts';

// A script monitoring several builds keeps its partial results. The last build
// cannot finish until the model has actually received the new instruction.
const correction = 'Run the small suite instead';
let id = '';
export default {
  session: 0,
  pi: { extensions: ['builtin:codemode'], settings: { defaultTools: ['+codemode'] } },
  files: () => ({
    'agent/extensions/observe.ts': `export default pi => {
      let count = 0, active;
      pi.on('tool_execution_start', (e, ctx) => {
        if (e.toolName !== 'wait' || e.args.timeout_ms !== 30000) return;
        active = e.toolCallId;
        ctx.ui.setStatus('observer', 'Monitoring builds ' + ++count);
      });
      pi.on('tool_execution_end', (e, ctx) => {
        if (e.toolCallId === active) ctx.ui.setStatus('observer', undefined);
      });
    }`,
  }),
  model({ messages, turn }, t) {
    if (turn === 1) return t.call('codemode', { code: `
      const launch = notify => tools.job_run({ command: 'read -r suite && printf %s "$suite"', stdin: true, notify, timeoutSeconds: 15 });
      const [first, second, last] = await Promise.all([launch(true), launch(false), launch(false)]);
      const message = tools.wait({ messageFrom: first.id, timeout_ms: 20000 });
      const completion = tools.wait({ completionOf: second.id, timeout_ms: 20000 });
      const events = [];
      for (const timeout_ms of [10, 30000, 30000, 0]) events.push((await tools.wait({ timeout_ms })).event);
      await tools.send({ to: first.id, input: 'lint\\n' });
      await tools.send({ to: second.id, input: 'build\\n' });
      return { id: last.id, events, notice: (await message).message?.completion.output, result: (await completion).results?.[0].output };` });
    const last = latest(messages);
    if (turn === 2) {
      const script = messages.findLast(m => m.role === 'toolResult');
      t.check(script?.toolName === 'codemode' && !script.isError && last.role === 'user' && contentText(last.content) === correction,
        'expected the script result and correction together');
      const data = JSON.parse(script.content.at(-1).text);
      t.check(data.events.join() === 'timeout,interrupted,interrupted,timeout', 'wrong events for consecutive inbox waits');
      t.check(data.notice === 'lint' && data.result === 'build', 'steering interrupted a targeted script wait');
      id = data.id;
      return t.call('send', { to: id, input: 'small\n' });
    }
    if (turn === 3) return t.call('wait', { completionOf: id });
    const [job] = JSON.parse(contentText(last.content)).results;
    t.check(turn === 4 && job.id === id && job.exitCode === 0 && job.output === 'small', 'lost work after steering');
    t.check(messages.filter(m => m.role === 'user' && contentText(m.content) === correction).length === 1, 'duplicate correction');
    return 'Small suite complete';
  },
  async run(t) {
    const request = t.prompt('Monitor the builds');
    await t.sees(/Monitoring builds 1/, { within: 5 });
    try {
      await t.press(`\x1b[200~${correction}\x1b[201~\r`, { shows: /Small suite complete/, within: 5 });
    } catch (error) {
      const { text } = await t.screen();
      if (text.includes(`Steering: ${correction}`)) {
        t.check(!text.includes('Monitoring builds 1'), 'active inbox wait blocked with correction queued');
        t.check(!text.includes('Monitoring builds 2'), 'next inbox wait blocked with correction queued');
      }
      throw error;
    }
    await request;
  },
} satisfies Scenario;
