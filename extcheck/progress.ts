import { writeFileSync } from 'node:fs';
import { contentText } from '@earendil-works/pi-ai';
import type { Scenario } from 'pi-extcheck';
import { latest } from './lib/turn.ts';

// Release a background task only after the parent has gone idle AND the
// person is watching it. The next answer must finish with the view still open.
let job = true, step = 0, id = '';
export default {
  session: 0,
  files: () => ({
    'agent/extensions/question.ts': `export default pi => {
      pi.on('session_start', (_, ctx) => {
        if (ctx.mode === 'tui') ctx.ui.onTerminalInput(key => {
          if (key !== '?') return;
          void ctx.ui.confirm('Publish the build?', 'This is a test.');
          return { consume: true };
        });
      });
    }`,
  }),
  async model({ agent, messages }, t) {
    if (agent) {
      await t.until('review');
      return 'Review complete';
    }
    if (++step === 1) return job
      ? t.call('job_run', { command: 'until test -f release; do sleep .02; done; printf built', label: 'Build', notify: true, timeoutSeconds: 12 })
      : t.call('agent_run', { subagent_type: 'general-purpose', prompt: 'Review the change', description: 'Review' });
    const data = JSON.parse(contentText(latest(messages).content));
    if (step === 2) {
      id = data.id;
      return 'Started';
    }
    t.check(step === 3 && data.from === id && (job ? data.completion.output === 'built' : data.completion.result === 'Review complete'),
      'expected one completion for the task being viewed');
    return 'Received';
  },
  async run(t) {
    for (job of [true, false]) {
      step = 0;
      await t.prompt(job ? 'Start a build' : 'Get a review');
      t.check(step === 2, 'parent must be idle before opening the view');
      const menu = job ? /live · .*finished/ : /Runs +Profiles +Settings/;
      await t.press(`\x1b[200~/${job ? 'jobs' : 'agents'}\x1b[201~\r`, { shows: menu });
      if (job) {
        await t.press('enter', { shows: /x stop/ });
        // Pi emits just one prompt start/end pair for a stack of views.
        await t.press('?', { shows: /Publish the build/ });
        writeFileSync(`${t.project}/release`, 'ready');
        await t.sees(/notice pending/, { within: 4 });
        t.check(step === 2, 'a stacked question must hold idle delivery');
        await t.press('escape', { gone: /Publish the build/ });
      } else {
        await t.arrived('review');
        await t.press('enter', { shows: /› Conversation/ });
        await t.press('c', { shows: /· Conversation/ });
        t.signal('review');
      }
      await t.settle({ within: 4 });
      t.check(step === 3, 'closing the progress view must not be required');
      await t.sees(job ? /built/ : /Conversation snapshot/);
      if (!job) await t.press('escape', { gone: /Conversation snapshot/ });
      await t.press('escape', { shows: menu });
      await t.press('escape', { gone: menu });
      t.check(step === 3, 'duplicate wake on close');
    }
  },
} satisfies Scenario;
