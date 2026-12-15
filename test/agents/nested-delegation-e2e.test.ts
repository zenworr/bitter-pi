import { expect, it } from 'vitest';
import { agentCall, firstUserText, poll, project, runPrintMode, toolResults, tools } from './helpers/print-mode-runner.ts';

const marker = 'WORKER-REACHED-THE-TOP';

it.each([false, true])('delegates through an opted-in child (nested background: %s)', async background => {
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
            ...(background ? { run_in_background: true } : {}),
          });
        }
        if (!background) return 'orchestrator saw: ' + spawned;
        const [result] = toolResults(ctx, 'get_subagent_result');
        return result ? 'orchestrator polled: ' + result : poll(spawned, true);
      }
      if (spawned) return 'parent saw: ' + spawned;
      return agentCall({ subagent_type: 'orchestrator', description: 'delegate', prompt: 'delegate', run_in_background: false });
    },
  });

  expect(observed.get('delegate')).toEqual(expect.arrayContaining(['Agent', 'get_subagent_result', 'steer_subagent']));
  expect(observed.get('leaf')).toBeDefined();
  expect(observed.get('leaf')).not.toContain('Agent');
  expect(run.results[0]).toContain(background ? 'orchestrator polled' : 'orchestrator saw');
  expect(run.results[0]).toContain(marker);
  expect(run.responseText).toContain(marker);
});
