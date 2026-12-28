import { contentText } from '@earendil-works/pi-ai';
import type { Scenario } from 'pi-extcheck';
import { latest } from './lib/turn.ts';

// Control of a failed lead's workers moves to the main agent and back. A full pool must
// refuse the resume without moving it. A wait begun in between must end when control returns.
const roles = new Map<string, string>();
let lead = '', first = '', second = '', filler = '', done = false;
const task = (name: string, notify = false) => ({ name, description: name, prompt: name, subagent_type: 'general-purpose', notify });
const texts = (messages: any[]) => messages.filter(m => m.role === 'user').flatMap(m => contentText(m.content).split('\n'));
const mail = (messages: any[]) => texts(messages).filter(s => s.startsWith('{"from"')).map(s => JSON.parse(s));
const stopped = (r: any) => r?.state === 'stopped' && r.stopReason === 'supervisor';

export default {
  session: 0,
  files: () => ({ 'agent/subagents.json': JSON.stringify({ maxConcurrent: 3 }) }),
  pi: { extensions: ['builtin:codemode'], settings: { defaultTools: ['+codemode'] } },
  async model({ agent, messages, sessionId, turn }, t) {
    const last = latest(messages), text = contentText(last.content);
    if (agent && turn === 1) roles.set(sessionId, text);
    const role = agent ? roles.get(sessionId) : 'main';
    const data = () => JSON.parse(text);

    if (role === 'First' || role === 'Filler') {
      await t.until('never');
      return 'Never collected';
    }
    if (role === 'Second') {
      await t.until('second');
      return 'Second finished';
    }
    if (role === 'Lead') {
      if (turn === 1) return t.call('agent_run', task('First', true));
      if (turn === 2) {
        first = data().id;
        return t.call('agent_run', task('Second'));
      }
      if (turn === 3) {
        second = data().id;
        return t.fail('Private failure');
      }
      if (turn === 4) {
        const letters = mail(messages);
        t.check(letters.length === 1 && letters[0].from === first && stopped(letters[0].completion),
          'resumed lead did not learn who stopped its worker');
        return t.call('wait', { completionOf: first });
      }
      const [row] = data().results;
      if (turn === 5) {
        t.check(row.id === first && stopped(row), 'resumed lead could not collect the stopped worker');
        await t.until('returned');
        t.signal('second');
        return t.call('wait', { completionOf: second });
      }
      t.check(row.result === 'Second finished', 'resumed lead did not collect the surviving worker');
      return 'Recovered';
    }

    // The main agent
    if (turn === 1) return t.call('agent_run', task('Lead'));
    if (turn === 2) {
      lead = data().id;
      return t.call('wait', { completionOf: lead });
    }
    if (turn === 3) {
      const [row] = data().results;
      t.check(row.state === 'error' && row.runningChildren === 2, 'failed lead does not report its running workers');
      return t.call('agent_run', task('Filler'));
    }
    if (turn === 4) {
      filler = data().id;
      t.check(data().freeSlots === 0, 'the pool is not full');
      return t.call('agent_run', { resume: lead, prompt: 'Continue', description: 'Too early' }, { mayFail: true });
    }
    if (turn === 5) {
      t.check(last.isError, 'a full pool queued the failed lead');
      if (!last.isError) return 'No one is in control';
      // Only the supervisor can do this, so the refusal left it in control.
      return t.call('stop', { id: first });
    }
    if (turn === 6) return t.call('wait', { completionOf: first });
    if (turn === 7) {
      t.check(stopped(data().results[0]), 'the stop was not attributed to the supervisor');
      return t.call('codemode', { code: `
        const pending = tools.wait({ completionOf: ${JSON.stringify(second)} }).then(() => 'collected', e => String(e.message ?? e));
        // Give the wait time to start, and check that it was allowed to.
        const { results: [row] } = await tools.wait({ completionOf: ${JSON.stringify(second)}, timeout_ms: 50 });
        const { invocation } = await tools.agent_run({ resume: ${JSON.stringify(lead)}, prompt: 'Continue', description: 'Second pass', notify: false });
        const late = tools.wait({ completionOf: ${JSON.stringify(filler)}, timeout_ms: 2000 }).then(() => 'still waiting');
        return [row.state, invocation, await Promise.race([pending, late])];` });
    }
    if (turn === 8) {
      const [state, invocation, outcome] = JSON.parse((last.content.at(-1) as any).text);
      t.check(state === 'running' && invocation === 2, 'the wait or the resume did not start');
      t.check(/uncontrolled/i.test(outcome), `the earlier wait did not end when control returned: ${outcome}`);
      t.signal('returned');
      return t.call('wait', { completionOf: lead });
    }
    if (turn === 9) {
      const [row] = data().results;
      done = row.state === 'completed' && row.result === 'Recovered' && row.invocation === 2 && !row.runningChildren;
      return t.call('stop', { id: filler });
    }
    return 'Done';
  },
  async run(t) {
    await t.prompt('Delegate');
    t.check(done, 'lead did not finish with both workers accounted for');
    t.signal('never');
  },
} satisfies Scenario;
