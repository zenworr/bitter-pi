import { readFileSync } from 'node:fs';
import { contentText } from '@earendil-works/pi-ai';
import type { Scenario } from 'pi-extcheck';
import { latest } from './lib/turn.ts';

// Unlike a failure (see recovery), an explicit stop cancels the work below the lead and
// returns its unread mail. First stop a running lead, then one that has already failed.
const roles = new Map<string, string>();
let lead = '', peer = '', worker = '', second = '', mainSent = 0, peerSent = 0, returned = false, finished = false;
const task = (name: string) => ({ name, description: name, prompt: name, subagent_type: 'general-purpose', notify: false });
const texts = (messages: any[]) => messages.filter(m => m.role === 'user').flatMap(m => contentText(m.content).split('\n'));
const mail = (messages: any[]) => texts(messages).filter(s => s.startsWith('{"from"')).map(s => JSON.parse(s));
const listed = (path: string, id: string) =>
  readFileSync(path, 'utf8').trim().split('\n').map(line => JSON.parse(line)).find(r => r.id === id);
const receipt = (m: any, sent: number) => m?.from === lead && m.undelivered?.reason === 'stopped' &&
  sent > 0 && m.undelivered.timestamp === sent && m.timestamp >= sent;

export default {
  session: 0,
  async model({ agent, messages, sessionId, turn }, t) {
    const last = latest(messages), text = contentText(last.content);
    if (agent && turn === 1) roles.set(sessionId, text);
    const role = agent ? roles.get(sessionId) : 'main';
    const data = () => JSON.parse(text);

    if (role === 'Worker') {
      await t.until('held');
      return 'Never collected';
    }
    if (role === 'Second worker') {
      if (turn === 1) {
        await t.until('failed');
        return t.call('send', { to: lead, input: 'Late note' }, { mayFail: true });
      }
      t.check(!last.isError && data().pendingResume === true, 'worker could not leave mail for its failed lead');
      await t.until('late');
      return 'Never collected';
    }
    if (role === 'Peer') {
      if (turn === 1) {
        await t.arrived('held', 2);
        return t.call('send', { to: lead, input: 'Peer note' });
      }
      if (turn === 2) {
        peerSent = data().timestamp;
        return t.fail('Peer failure');
      }
      if (turn === 3) {
        t.signal('peer');
        return t.call('wait', { timeout_ms: 2000 });
      }
      returned = receipt(data().message, peerSent);
      t.check(returned, 'peer did not learn that its message was discarded');
      return 'Noted';
    }
    if (role === 'Lead') {
      if (turn === 1) return t.call('agent_run', task('Worker'));
      if (turn === 2) {
        worker = data().id;
        await t.until('held');
        return 'Never collected';
      }
      t.check(!mail(messages).length, 'stopped lead received discarded mail after resuming');
      if (text === 'Try again') return t.call('wait', { completionOf: worker });
      if (text === 'Finish') return t.call('wait', { completionOf: second });
      if (second) {
        t.check(last.toolName === 'wait' && data().results[0].id === second &&
          data().results[0].state === 'stopped' && data().results[0].stopReason === 'caller',
          'resumed lead could not collect the worker stopped with it');
        return 'Finished';
      }
      if (last.toolName === 'wait') {
        t.check(data().results[0].state === 'stopped', 'stopping the lead left its worker running');
        return t.call('agent_run', task('Second worker'));
      }
      second = data().id;
      return t.fail('Private failure');
    }

    // The main agent. Returned mail can arrive beside any result, so read the results by tool.
    const result = messages.findLast(m => m.role === 'toolResult'), value = result && !result.isError && JSON.parse(contentText(result.content));
    if (turn === 1) return t.call('agent_run', task('Lead'));
    if (turn === 2) {
      lead = value.id;
      return t.call('agent_run', task('Peer'));
    }
    if (turn === 3) {
      peer = value.id;
      return t.call('wait', { completionOf: peer });
    }
    if (turn === 4) {
      t.check(value.results[0].state === 'error', 'peer did not fail before the stop');
      return t.call('agent_run', { resume: peer, description: 'Peer', prompt: 'Check pending mail', notify: false });
    }
    if (turn === 5) {
      await t.until('peer');
      return t.call('send', { to: lead, input: 'Main note' });
    }
    if (turn === 6) {
      mainSent = value.timestamp;
      return t.call('stop', { id: lead });
    }
    if (turn === 7) return t.call('wait', { completionOf: lead });
    if (turn === 8) {
      t.check(value.results[0].state === 'stopped' && !value.results[0].runningChildren, 'lead did not stop with its work');
      const letters = mail(messages);
      t.check(letters.length === 1 && receipt(letters[0], mainSent), 'main agent did not learn that its message was discarded');
      return t.call('agent_run', { ...task('Lead'), subagent_type: undefined, resume: lead, prompt: 'Try again' });
    }
    if (turn === 9) return t.call('wait', { completionOf: lead });
    if (turn === 10) {
      t.check(value.results[0].state === 'error' && value.results[0].runningChildren === 1, 'second worker did not survive the failure');
      if (!value.results[0].runningChildren) return 'Nothing left to stop';
      t.signal('failed');
      await t.arrived('late');
      return t.call('stop', { id: lead });
    }
    if (turn === 11) return t.call('wait', { completionOf: [lead, second], timeout_ms: 5000 });
    if (turn === 12) {
      const { state } = value.results[1];
      t.check(state === 'stopped', 'stopping the failed lead left its worker running');
      if (state !== 'stopped') return 'Still running';
      return t.call('processes', {});
    }
    if (turn === 13) {
      const child = listed(value.path, second);
      t.check(!child || child.state === 'stopped', 'stopping the failed lead left its worker running');
      t.check(!listed(value.path, lead).pendingMessages, 'stopping the failed lead kept its mail');
      return t.call('agent_run', { ...task('Lead'), subagent_type: undefined, resume: lead, prompt: 'Finish' });
    }
    if (turn === 14) return t.call('wait', { completionOf: lead });
    finished = value.results[0].result === 'Finished' && value.results[0].invocation === 3;
    t.check(mail(messages).length === 1, 'main agent received more than one non-delivery');
    return 'Done';
  },
  async run(t) {
    await t.prompt('Delegate');
    t.check(finished, 'stopped lead did not resume cleanly');
    t.check(returned, 'peer did not learn that its message was discarded');
    t.signal('held');
    t.signal('late');
  },
} satisfies Scenario;
