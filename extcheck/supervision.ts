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

// Ask about the same live worker before, during and after supervision.
const probe = () => `
  const id = ${JSON.stringify(second)};
  const denied = call => call.then(() => 'allowed', e => String(e.message ?? e));
  const privateCalls = async () => [
    await denied(tools.history({ id })),
    await denied(tools.agent_run({ resume: id, prompt: 'Mine', description: 'Take over' })),
  ];
  const asPeer = async () => [
    ...await privateCalls(),
    await denied(tools.wait({ completionOf: id, timeout_ms: 0 })),
    await denied(tools.stop({ id })),
  ];`;
const peerDenied = ([history, resume, poll, stop]: string[]) => /Only the owner/.test(history) && /Only the owner/.test(resume)
  && /uncontrolled/.test(poll) && /uncontrolled/.test(stop);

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
        await t.until('healthy');
        return t.fail('Private failure');
      }
      if (turn === 4) {
        const letters = mail(messages);
        t.check(letters.length === 1 && letters[0].from === first && stopped(letters[0].completion),
          'resumed lead did not learn who stopped its worker');
        return t.call('wait', { completionOf: first });
      }
      if (turn === 5) {
        const [row] = data().results;
        t.check(row.id === first && stopped(row), 'resumed lead could not collect the stopped worker');
        return t.call('history', { id: second });
      }
      if (turn === 6) {
        t.check(data().count > 0, 'resumed lead lost access to its worker’s history');
        await t.until('returned');
        t.signal('second');
        return t.call('wait', { completionOf: second });
      }
      t.check(data().results[0].result === 'Second finished', 'resumed lead did not collect the surviving worker');
      return 'Recovered';
    }

    // The main agent
    if (turn === 1) return t.call('agent_run', task('Lead'));
    if (turn === 2) {
      lead = data().id;
      await t.arrived('healthy');
      await t.arrived('second'); // The worker has a transcript and a live inference to inspect.
      return t.call('codemode', { code: `${probe()} return await asPeer();` });
    }
    if (turn === 3) {
      t.check(peerDenied(JSON.parse((last.content.at(-1) as any).text)), 'main agent could act on a healthy lead’s worker');
      t.signal('healthy');
      return t.call('wait', { completionOf: lead });
    }
    if (turn === 4) {
      const [row] = data().results;
      t.check(row.state === 'error' && row.runningChildren === 2, 'failed lead does not report its running workers');
      return t.call('agent_run', task('Filler'));
    }
    if (turn === 5) {
      filler = data().id;
      t.check(data().freeSlots === 0, 'the pool is not full');
      return t.call('agent_run', { resume: lead, prompt: 'Continue', description: 'Too early' }, { mayFail: true });
    }
    if (turn === 6) {
      t.check(last.isError, 'a full pool queued the failed lead');
      if (!last.isError) return 'No one is in control';
      // Only the supervisor can do this, so the refusal left it in control.
      return t.call('stop', { id: first });
    }
    if (turn === 7) return t.call('wait', { completionOf: first });
    if (turn === 8) {
      t.check(stopped(data().results[0]), 'the stop was not attributed to the supervisor');
      return t.call('codemode', { code: `
        ${probe()}
        const [history, resume] = await privateCalls();
        const signature = await api('wait');
        const pending = tools.wait({ completionOf: id }).then(() => 'collected', e => String(e.message ?? e));
        // Give the wait time to start, and check that it was allowed to.
        const { results: [row] } = await tools.wait({ completionOf: id, timeout_ms: 50 });
        const { invocation } = await tools.agent_run({ resume: ${JSON.stringify(lead)}, prompt: 'Continue', description: 'Second pass', notify: false });
        const late = tools.wait({ completionOf: ${JSON.stringify(filler)}, timeout_ms: 2000 }).then(() => 'still waiting');
        const outcome = await Promise.race([pending, late]);
        return [row, invocation, outcome, history, resume, signature, await asPeer()];` });
    }
    if (turn === 9) {
      const [row, invocation, outcome, history, resume, signature, after] = JSON.parse((last.content.at(-1) as any).text);
      t.check(peerDenied(after), 'main agent could act on the resumed lead’s worker');
      t.check(/supervis/i.test(history) && /supervis/i.test(resume), `supervision did not explain transcript and resume limits: ${history}, ${resume}`);
      const fields = ['activity', 'activityStartedAt', 'lastProgressAt', 'toolName'];
      const [notice, results] = signature.split('results?');
      t.check(fields.every(f => results?.includes(f + '?:') && !notice.includes(f + '?:')), `wait signature misplaced live progress: ${signature}`);
      t.check(row.activity === 'inference' && row.lastProgressAt >= row.activityStartedAt, 'supervisor could not poll live progress');
      t.check(row.state === 'running' && invocation === 2, 'the wait or the resume did not start');
      t.check(/uncontrolled/i.test(outcome), `the earlier wait did not end when control returned: ${outcome}`);
      t.signal('returned');
      return t.call('wait', { completionOf: lead });
    }
    if (turn === 10) {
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
