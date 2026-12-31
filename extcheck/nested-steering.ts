import { contentText } from '@earendil-works/pi-ai';
import type { Scenario } from 'pi-extcheck';
import { latest } from './lib/turn.ts';

// A script monitoring several builds keeps its partial results. The last build
// cannot finish until the model has actually received the new instruction.
const correction = 'Run the small suite instead';
const queued = 'Include lint', running = 'Skip integration', redirect = 'Use the debug build';
const task = (name: string) => ({ subagent_type: 'general-purpose', prompt: name, description: name, name, notify: false });
let id = '', lead = '', worker = '', collected = false;
export default {
  session: 0,
  pi: { extensions: ['builtin:codemode'], settings: { defaultTools: ['+codemode'] } },
  files: () => ({
    'agent/subagents.json': JSON.stringify({ maxConcurrent: 2 }),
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
  async model({ agent, messages, turn }, t) {
    const last = latest(messages), text = contentText(last.content);
    if (agent) {
      if (text === 'Hold') { await t.until('room'); return 'Released'; }
      if (text === 'Worker') { await t.until('redirected'); return 'Build finished'; }
      const users = messages.filter(m => m.role === 'user').map(m => contentText(m.content));
      const result = messages.findLast(m => m.role === 'toolResult');
      if (turn === 1) {
        t.check(users.includes(queued), 'missing queued user instruction');
        await t.until('review');
        return t.call('codemode', { code: `return [await tools.wait({timeout_ms: 0}), await tools.wait({timeout_ms: 0})]` });
      }
      if (turn === 2) {
        const [mail, poll] = JSON.parse(result.content.at(-1).text);
        t.check(mail.message?.input === 'Ordinary mail' && poll.event === 'timeout', 'script consumed the menu correction');
        t.check(users.includes(running), 'missing running user instruction');
        return t.call('agent_run', task('Worker'));
      }
      if (turn === 3) {
        worker = JSON.parse(text).id;
        return t.call('wait', { completionOf: worker, timeout_ms: 5000 }, { mayFail: true });
      }
      if (turn === 4) {
        t.check(result.isError && /interrupted by user steering/.test(contentText(result.content)) && text === redirect,
          'lead did not receive user input during its direct wait');
        t.signal('redirected');
        return t.call('wait', { completionOf: worker });
      }
      t.check(turn === 5 && JSON.parse(contentText(result.content)).results[0].result === 'Build finished', 'lost worker result');
      t.check([queued, running, redirect].every(note => users.filter(s => s === note).length === 1), 'lost or repeated menu input');
      t.check(users.some(s => s.includes('Pending mail')), 'lost simultaneous peer mail');
      return 'Review finished';
    }
    if (turn === 5) return t.call('codemode', { code: `
      const hold = () => tools.agent_run(${JSON.stringify(task('Hold'))});
      await Promise.all([hold(), hold()]);
      return await tools.agent_run(${JSON.stringify(task('Lead'))});` });
    if (turn === 6) {
      const receipt = JSON.parse(last.content.at(-1).text);
      t.check(receipt.state === 'queued', 'lead did not queue');
      lead = receipt.id;
      return 'Queued review';
    }
    if (turn === 7 || turn === 9) return t.call('send', { to: lead, input: text });
    if (turn === 8 || turn === 10) return 'Sent';
    if (turn === 11) return t.call('wait', { completionOf: lead, timeout_ms: 5000 });
    if (turn === 12) {
      collected = JSON.parse(text).results[0].result === 'Review finished';
      return 'Collected';
    }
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

    // Message the same lead before it starts, while it runs Code Mode, then
    // during a direct wait. Only the corrected lead can release the worker.
    async function message(note: string) {
      const menu = t.prompt('/agents');
      await t.sees(/Runs +Profiles +Settings/);
      if (note === queued) {
        await t.press('down');
        await t.press('down', { shows: /› ○ Lead/ });
      }
      await t.press('enter', { shows: /› Conversation/ });
      if (note === redirect) await t.sees(/Activity +Waiting for mail or results/);
      await t.press('right', { shows: /› Message/ });
      await t.press('enter', { shows: /Message Lead/ });
      await t.press(note + '\r', { shows: /Message sent to Lead/ });
      await t.sees(/Runs +Profiles +Settings/);
      await t.press('escape', { gone: /Runs +Profiles +Settings/ });
      await menu;
    }
    await t.prompt('Delegate review');
    await message(queued);
    t.signal('room');
    await t.arrived('review');
    await t.prompt('Ordinary mail');
    await message(running);
    t.signal('review');
    await t.arrived('redirected');
    await t.prompt('Pending mail');
    await message(redirect);
    await t.prompt('Collect review');
    t.check(collected, 'lead did not collect its worker after steering');
  },
} satisfies Scenario;
