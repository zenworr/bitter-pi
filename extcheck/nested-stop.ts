import { contentText } from '@earendil-works/pi-ai';
import type { Scenario } from 'pi-extcheck';
import { latest } from './lib/turn.ts';

let lead = '', helper = '', sibling = '', leaf = '', collected = false;
const task = (name: string) => ({ name, description: name, prompt: name, subagent_type: 'general-purpose', notify: name === 'Helper' });

export default {
  session: 0,
  files: () => ({ 'agent/subagents.json': JSON.stringify({ maxSubagentDepth: 3 }) }),
  async model({ agent, messages, turn }, t) {
    const last = latest(messages);
    if (!agent && turn === 1) return t.call('agent_run', task('Lead'));
    if (agent && turn === 1) {
      switch (contentText(last.content)) {
        case 'Lead': return t.call('agent_run', task('Sibling'));
        case 'Sibling': await t.until('sibling'); return 'Still working';
        case 'Helper': return t.call('agent_run', task('Leaf'));
        case 'Leaf': return t.call('wait', {}, { mayFail: true });
      }
    }
    if (!agent && turn === 3) {
      t.check(last.isError && contentText(last.content).includes('uncontrolled'), 'main agent could stop a nested helper');
      return 'Not my helper';
    }
    if (!agent && turn === 4) return t.call('wait', { completionOf: lead });
    const data = JSON.parse(contentText(last.content));
    if (!agent) {
      if (turn === 2) {
        lead = data.id;
        await t.arrived('ready');
        return t.call('stop', { id: helper }, { mayFail: true });
      }
      collected = data.results[0].result === 'Sibling finished' && data.results[0].state === 'completed';
      return 'Collected';
    }
    if (last.toolName === 'agent_run') {
      if (data.depth === 3) {
        leaf = data.id;
        await t.until('ready');
        return t.call('wait', { completionOf: leaf }, { mayFail: true });
      }
      if (turn === 2) { sibling = data.id; return t.call('agent_run', task('Helper')); }
      helper = data.id;
      return t.call('wait', {});
    }
    if (data.message) {
      const { from, completion } = data.message;
      t.check(from === helper && completion.state === 'stopped' && completion.stopReason === 'user', 'lead missed the helper stop');
      return t.call('wait', { completionOf: sibling });
    }
    t.check(data.results[0].id === sibling && data.results[0].result === 'Still working', 'sibling was interrupted');
    return 'Sibling finished';
  },
  async run(t) {
    await t.prompt('Delegate');
    t.signal('ready');
    await t.arrived('sibling');
    const menu = t.prompt('/agents');
    await t.sees(/Running +4/);
    await t.press('down', { shows: /› ● ↳ Helper/ });
    await t.press('enter', { shows: /Conversation +Stop/ });
    await t.press('right', { shows: /› Stop/ });
    await t.press('enter', { shows: /Stop this run/ });
    await t.sees(new RegExp(helper));
    await t.press('enter', { shows: /Running +2/ });
    await t.sees(/○ ↳ Helper/);
    await t.sees(/○ ↳ Leaf/);
    await t.sees(/● ↳ Sibling/);
    await t.press('escape');
    await menu;
    t.signal('sibling');
    await t.prompt('Collect');
    t.check(collected, 'lead did not finish normally');
  },
} satisfies Scenario;
