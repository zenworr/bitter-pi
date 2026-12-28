import { readFileSync } from 'node:fs';
import { contentText } from '@earendil-works/pi-ai';
import type { Scenario } from 'pi-extcheck';
import { latest } from './lib/turn.ts';

// The lead's request fails while its worker is still busy. The main agent can see
// and collect that work, but only the resumed lead gets the mail and the control back.
const roles = new Map<string, string>();
let lead = '', worker = '', scout = '', before = 0, after = 0, collected = false, wakes = 0;
const task = (name: string, notify = true) => ({ name, description: name, prompt: name, subagent_type: 'general-purpose', notify });
const texts = (messages: any[]) => messages.filter(m => m.role === 'user').flatMap(m => contentText(m.content).split('\n'));
const mail = (messages: any[]) => texts(messages).filter(s => s.startsWith('{"from"')).map(s => JSON.parse(s));

export default {
  session: 0,
  async model({ agent, messages, sessionId, turn }, t) {
    const last = latest(messages), text = contentText(last.content);
    if (agent && turn === 1) roles.set(sessionId, text);
    const role = agent ? roles.get(sessionId) : 'main';
    const data = () => JSON.parse(text);

    if (role === 'Scout') {
      await t.until('scout');
      return 'Scout finished';
    }
    if (role === 'Worker') {
      if (turn === 1) {
        await t.arrived('lead');
        return t.call('send', { to: lead, input: 'Before the failure' });
      }
      if (turn === 2) {
        before = data().timestamp;
        t.signal('lead');
        await t.until('failed');
        return t.call('send', { to: lead, input: 'After the failure' }, { mayFail: true });
      }
      if (turn === 3) {
        t.check(!last.isError && data().id === lead && data().pendingResume === true, 'worker could not leave mail for its failed lead');
        after = data().timestamp;
        return t.call('wait', { messageFrom: lead, timeout_ms: 0 });
      }
      t.check(data().event === 'closed' && data().pendingResume === true, 'worker expected a reply from an inactive lead');
      await t.until('worker');
      return 'Worker finished';
    }
    if (role === 'Lead') {
      if (turn === 1) return t.call('agent_run', task('Worker'));
      if (turn === 2) {
        worker = data().id;
        return t.call('agent_run', task('Scout'));
      }
      if (turn === 3) {
        scout = data().id;
        await t.until('lead');
        return t.fail('Private failure');
      }
      const letters = mail(messages);
      if (turn === 4) {
        t.check(texts(messages).includes('Continue'), 'lead did not resume its own conversation');
        t.check(letters.length === 3, `resumed lead received ${letters.length} of 3 queued messages`);
        const [first, second, third] = letters;
        t.check(letters.every(m => m.invocation === 1) && first.from === worker && first.input === 'Before the failure' &&
          second.from === worker && second.input === 'After the failure', 'queued mail lost its sender or order');
        t.check(before > 0 && first.timestamp === before && second.timestamp === after, 'queued mail lost its original send time');
        t.check(third.from === scout && third.completion.result === 'Scout finished', 'resumed lead missed a result from the outage');
        t.signal('resumed');
        await t.until('denied');
        t.signal('worker');
        return t.call('wait', { completionOf: worker });
      }
      const [row] = data().results;
      t.check(turn === 5 && row.state === 'completed' && row.result === 'Worker finished' && row.invocation === 1,
        'lead did not collect the surviving worker');
      t.check(letters.length === 3, 'lead received mail twice');
      return 'Recovered';
    }

    // The main agent
    if (turn === 1) return t.call('agent_run', task('Lead'));
    if (turn === 2) {
      lead = data().id;
      return t.call('wait', { messageFrom: lead });
    }
    if (turn === 3) {
      const { from, completion } = data().message;
      t.check(from === lead && completion.state === 'error', 'main agent did not learn of the failure');
      t.check(completion.runningChildren === 2, `failure notice counted ${completion.runningChildren} running children, not 2`);
      t.check(completion.pendingMessages === 1, `failure notice counted ${completion.pendingMessages} pending messages, not 1`);
      return t.call('wait', { completionOf: worker, timeout_ms: 100 });
    }
    if (turn === 4) {
      const { event, results: [row] } = data();
      t.check(event === 'timeout' && row.state === 'running', 'the failure stopped the worker');
      if (row.state !== 'running') return 'Nothing left to recover';
      t.signal('failed');
      await t.arrived('worker');
      t.signal('scout');
      return t.call('wait', { completionOf: [lead, scout] });
    }
    if (turn === 5) {
      const [failed, done] = data().results;
      t.check(failed.state === 'error' && failed.runningChildren === 1, 'failed lead does not report its running worker');
      t.check(done.state === 'completed' && done.result === 'Scout finished', 'main agent could not collect a surviving child');
      // Race a supervisor's stop against completion: the lead still owns the notice.
      return t.call('stop', { id: scout });
    }
    if (turn === 6) return t.call('processes', {});
    if (turn === 7) {
      const rows = readFileSync(data().path, 'utf8').trim().split('\n').map(line => JSON.parse(line));
      const child = rows.find(r => r.id === worker), failed = rows.find(r => r.id === lead);
      t.check(child?.state === 'running' && child.controlled === true && child.parentId === lead, 'surviving worker is not listed as controlled');
      t.check(failed.pendingMessages === 3, `failed lead lists ${failed.pendingMessages} pending messages, not 3`);
      return t.call('agent_run', { resume: worker, prompt: 'Report to me', description: 'Take over' }, { mayFail: true });
    }
    if (turn === 8) {
      t.check(last.isError, 'main agent took over a worker it did not launch');
      return t.call('agent_run', { resume: lead, prompt: 'Continue', description: 'Second pass' });
    }
    if (turn === 9) {
      t.check(data().id === lead && data().invocation === 2, 'lead resumed under another ID');
      await t.until('resumed');
      return t.call('wait', { completionOf: worker, timeout_ms: 0 }, { mayFail: true });
    }
    if (turn === 10) {
      t.check(last.isError && text.includes('ncontrolled'), 'main agent kept control after the lead resumed');
      return 'Lead resumed';
    }
    // The only wake: nothing from the worker, and no second failure notice.
    wakes++;
    const { from, invocation, completion } = data();
    collected = from === lead && invocation === 2 && completion.state === 'completed' && completion.result === 'Recovered'
      && !completion.runningChildren && !completion.pendingMessages;
    return 'Collected';
  },
  async run(t) {
    await t.prompt('Delegate');
    t.signal('denied');
    await t.settle({ within: 5 });
    t.check(collected, 'resumed lead did not finish cleanly');
    t.check(wakes === 1, 'one completion notice after recovery');
  },
} satisfies Scenario;
