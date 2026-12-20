import { expect, it } from 'vitest';
import { agentCall, firstUserText, poll, project, runPrintMode, toolResults, tools } from './helpers/print-mode-runner.ts';

const marker = 'WORKER-REACHED-THE-TOP';

it.each([false, true])('delegates through an opted-in child (nested notify: %s)', async notify => {
  const workspace = project();
  const restricted = 'tools: read\nextensions: false';
  workspace.profile('orchestrator', restricted + '\nallowed_subagents: worker', 'Delegate to worker.');
  workspace.profile('worker', restricted, 'Do the work.');
  const observed = new Map<string, string[]>();
  const run = await runPrintMode({
    workspace,
    respond(ctx) {
      const task = firstUserText(ctx);
      observed.set(task, tools(ctx));
      if (task === 'leaf') return marker;
      const [spawned] = toolResults(ctx);
      if (task === 'delegate') {
        if (!spawned) {
          return agentCall({
            subagent_type: 'worker', prompt: 'leaf', description: 'leaf work',
            notify: notify,
          });
        }
        const [result] = toolResults(ctx, 'wait');
        return result ? 'orchestrator polled: ' + result : poll(spawned);
      }
      if (spawned) return toolResults(ctx, 'wait')[0] ?? poll(spawned);
      return agentCall({ subagent_type: 'orchestrator', description: 'delegate', prompt: 'delegate', notify: false });
    },
  });

  expect(observed.get('delegate')).toEqual(expect.arrayContaining(['agent_run', 'wait', 'send']));
  expect(observed.get('leaf')).toBeDefined();
  expect(observed.get('leaf')).not.toContain('agent_run');
  expect(run.waited[0]).toContain('orchestrator polled');
  expect(run.waited[0]).toContain(marker);
  expect(run.responseText).toContain(marker);
});
