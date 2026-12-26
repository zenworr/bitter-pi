import { contentText } from '@earendil-works/pi-ai';
import type { Scenario } from 'pi-extcheck';
import { latest } from './lib/turn.ts';

let id = '', cold = false, verified = false;
export default {
  session: 0,
  pi: { extensions: ['lib/visit.ts'] },
  async model({ agent, messages, turn }, t) {
    const last = latest(messages), text = contentText(last.content);
    if (agent) {
      if (cold) return 'Unexpected continuation';
      if (text === 'Stopper') return t.call('bash', { command: 'exec sleep 60' }, { mayFail: true });
      if (text !== 'Writer') throw Error(`unexpected worker: ${text}`);
      await t.until('finish');
      return 'Report written';
    }
    if (cold) {
      if (turn === 1) {
        const ids = messages.filter(m => m.role === 'toolResult' && m.toolName === 'agent_run').map(m => JSON.parse(contentText(m.content)).id);
        t.check(ids.length === 2, 'missing worker receipts');
        id = ids[1];
        return t.call('wait', { completionOf: ids });
      }
      if (turn === 2) {
        const [stopper, writer] = JSON.parse(text).results;
        t.check(stopper.state === 'stopped' && stopper.stopReason === 'user', 'lost a confirmed stop');
        t.check(writer.state === 'unknown' && !writer.stopReason && !writer.result, 'invented a final result');
        return t.call('history', { id }, { mayFail: true });
      }
      if (turn === 3) {
        t.check(last.isError && text.includes('unavailable'), 'history exposed a later leaf');
        return t.call('agent_run', { resume: id, description: 'Continue', prompt: 'Continue', notify: false });
      }
      if (turn === 4) return t.call('wait', { completionOf: id });
      const [row] = JSON.parse(text).results;
      verified = row.state === 'error' && row.error.includes('conversation changed');
      return 'Checked recovery';
    }
    if (last.role === 'user') {
      if (text === 'Start') return 'Boundary';
      if (text === 'Probe') return t.call('stop', { id }, { mayFail: true });
      return t.call('agent_run', { subagent_type: 'general-purpose', name: text, description: text, prompt: text, notify: false });
    }
    if (last.toolName === 'stop') {
      const reading = messages.map(m => contentText(m.content)).findLast(s => s.startsWith('[Pi] ctx '));
      t.check(reading && !/running|queued/.test(reading), 'reading counted a worker from another branch');
      t.check(last.isError && text.includes('uncontrolled'), 'model stopped an off-branch worker');
      return 'No access';
    }
    id = JSON.parse(text).id;
    // Place the return target after the writer's saved running checkpoint.
    if (turn !== 3) await t.arrived('finish');
    return turn === 3 ? 'First launched' : 'Second launched';
  },
  run: [async t => {
    await t.prompt('Start');
    await t.prompt('Stopper');
    await t.sees(/Stopper.*1 tool/);
    await t.prompt('/visit Boundary');
    await t.prompt('Probe');
    const menu = t.prompt('/agents');
    await t.sees(/Running on other branches +1/);
    await t.press('enter', { shows: /Conversation +Stop/ });
    await t.press('right', { shows: /› Stop/ });
    await t.press('enter', { shows: /Other branch · Stopper/ });
    await t.press('enter', { shows: /Other branches · results not saved +1/ });
    await t.press('escape');
    await menu;
    await t.prompt('/visit First launched');
    await t.prompt('Writer');
    await t.prompt('/visit First launched');
    const second = t.prompt('/agents');
    await t.sees(/Running on other branches +1/);
    t.signal('finish');
    await t.sees(/Other branches · results not saved +1/);
    await t.press('enter', { shows: /Report written/ });
    const details = (await t.screen()).text;
    t.check(!details.includes('Resume'), 'off-branch result offered Resume');
    t.check(details.includes('before quitting or reloading'), 'unsaved result has no deadline');
    await t.press('escape', { shows: /results not saved/ });
    await t.press('escape');
    await second;
    await t.prompt('Probe'); // Leave a saved leaf on this branch before quitting.
  }, async t => {
    cold = true;
    await t.prompt('/visit Second launched');
    const menu = t.prompt('/agents');
    await t.sees(/\? Writer/);
    await t.sees(/Outcome unknown/);
    await t.press('escape');
    await menu;
    await t.prompt('Check both records');
    t.check(verified, 'resume accepted a changed transcript');
  }],
} satisfies Scenario;
