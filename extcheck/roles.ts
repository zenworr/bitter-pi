import { writeFileSync } from 'node:fs';
import { contentText } from '@earendil-works/pi-ai';
import type { Scenario } from 'pi-extcheck';
import { latest } from './lib/turn.ts';

// Read the same two identities in chat, in a split pane, and in the run list.
// A branch change while the second agent is queued has a different consequence
// from a change while it is running. Return before the first slot opens.
let worker = '', reviewer = '', delivered = false;
export default {
  session: 0,
  pi: { extensions: ['lib/visit.ts', 'lib/system-tools.ts'] },
  files: () => ({
    'agent/subagents.json': JSON.stringify({ maxConcurrent: 1 }),
    'agent/agents/worker.md': '---\ndescription: Code review\n---\nCheck the source.',
    'agent/agents/advisor.md': '---\ndescription: Design review\nisolated: true\n---\nReview the design.',
    'project/version': '42',
  }),
  async model({ agent, messages, tools }, t) {
    const last = latest(messages), text = contentText(last.content);
    if (agent) {
      t.check(tools.some(tool => tool.name === 'read') && !tools.some(tool => tool.name === 'bash'),
        'the worker did not keep its accepted built-ins');
      if (text === 'Check version') return t.call('read', { path: 'version' });
      if (last.toolName === 'read') await t.until('review');
      if (text.includes('Also check tests')) delivered = true;
      return 'Done';
    }
    if (text === 'Start') {
      t.check(tools.find(tool => tool.name === 'agent_run')?.description.includes('Code review (built-ins: inherited'),
        'the roster did not report inherited built-ins');
      return t.call('agent_run', { name: 'Backend', subagent_type: 'worker',
        description: 'Inspect the API', prompt: 'Check version', notify: false });
    }
    if (text === 'Add review') return t.call('agent_run', { name: 'Design', subagent_type: 'advisor',
      description: 'Inspect the UI', prompt: 'Check layout', notify: false });
    if (text === 'Collect') return t.call('wait', { completionOf: [worker, reviewer] });
    if (text === 'Recheck') {
      t.check(!tools.some(tool => tool.name === 'read'), 'the caller still has read before warm resume');
      return t.call('agent_run', { resume: worker, description: 'Second pass', prompt: 'Recheck', notify: false });
    }
    if (last.toolName === 'agent_run') {
      const { id, invocation, profileUpdate, builtins } = JSON.parse(text);
      t.check(builtins?.join() === 'read', `wrong built-ins at acceptance: ${builtins}`);
      if (invocation === 2) return t.call('wait', { completionOf: id });
      if (!worker) {
        t.check(!profileUpdate, 'unchanged profile reported as edited');
        worker = id;
        return 'Backend launched';
      }
      t.check(profileUpdate?.includes('pinned built-ins: read; extensions: off') && !profileUpdate.includes('Review the design.'),
        'queued launch did not report the edited profile entry');
      reviewer = id;
      return 'Review requested';
    }
    t.check(JSON.parse(text).results.every(r => r.state === 'completed'), 'worker did not complete');
    return 'Collected';
  },
  async run(t) {
    await t.prompt('/select-tools read agent_run wait');
    await t.prompt('Start');
    await t.arrived('review');
    writeFileSync(`${t.home}/agent/agents/advisor.md`, '---\ndescription: Design review\ntools: read\nisolated: true\n---\nReview the design.');
    await t.prompt('Add review');
    await t.resize({ columns: 92, rows: 38 });
    const chat = (await t.screen()).text;
    t.check(chat.includes('↗ Backend · worker · Inspect the API') && chat.includes('↗ Design · advisor · queued at launch · Inspect the UI'),
      'launch must show identity and initial queue state');
    t.check(/● Backend +worker +Inspect the API.*% ctx/.test(chat), 'missing profile or context label in live panel');
    await t.press('ctrl+o', { shows: /Worker slots free at launch: 0 of 1/ });
    await t.press('ctrl+o', { gone: /Worker slots free at launch/ });
    await t.resize({ columns: 40, rows: 32 });
    const compact = (await t.screen()).text;
    t.check(/● Backend +worker/.test(compact) && /○ Design +advisor +queued/.test(compact), 'lost profiles on a phone');
    await t.resize({ columns: 110, rows: 38 });
    const menu = t.prompt('/agents');
    await t.sees(/› ● Backend +worker +Inspect the API/);
    await t.press('enter', { shows: /› Conversation/ });
    await t.press('right', { shows: /› Message/ });
    await t.press('enter', { shows: /Message Backend/ });
    await t.press('Also check tests\r', { shows: /Message sent to Backend/ });
    await t.sees(/Runs +Profiles +Settings/);
    await t.press('tab', { shows: /Design review/ });
    await t.press('enter', { shows: /Start agent/ });
    const profile = (await t.screen()).text;
    t.check(profile.includes('tools (built-in)') && /extensions +off \(isolated\)/.test(profile) && /skills +off \(isolated\)/.test(profile) && profile.includes('Files are still shared'),
      'profile obscured isolated settings');
    await t.press('escape', { gone: /Start agent/ });
    await t.press('escape', { gone: /Runs +Profiles +Settings/ });
    await menu;

    await t.prompt('/visit Backend launched');
    const away = t.prompt('/agents');
    await t.sees(/Queued on other branches/);
    await t.press('down', { shows: /› ○ Design/ });
    await t.press('enter', { shows: /before a slot opens, or this run will stop/ });
    await t.press('escape', { shows: /Queued on other branches/ });
    await t.press('escape', { gone: /Queued on other branches/ });
    await away;
    await t.prompt('/visit Review requested');
    t.signal('review');
    await t.prompt('Collect');
    t.check(delivered, 'message did not reach the named agent');
    // A warm worker keeps the built-ins it accepted, even when the caller's selection changes.
    await t.prompt('/select-tools agent_run wait');
    await t.prompt('Recheck');
    await t.sees(/↗ Backend · worker · Second pass .*run 2/);
  },
} satisfies Scenario;
