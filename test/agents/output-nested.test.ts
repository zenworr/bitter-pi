import { contentText } from '@earendil-works/pi-ai';
import { expect, it } from 'vitest';
import { agentCall, firstUserText, project, runPrintMode, toolResults } from './helpers/print-mode-runner.ts';

it('does not return a pre-notice answer or redeliver the unread notice on live resume', async () => {
  const workspace = project();
  workspace.profile('owner', 'allowed_subagents: worker');
  workspace.profile('worker');
  let turns = 0;
  const run = await runPrintMode({
    workspace,
    respond(ctx) {
      const task = firstUserText(ctx);
      if (task === 'leaf') return 'LEAF_RESULT';
      const results = toolResults(ctx);
      if (task === 'delegate') {
        turns++;
        if (!results.length) return agentCall({ subagent_type: 'worker', prompt: 'leaf', description: 'leaf', run_in_background: true });
        const last = ctx.messages.at(-1);
        if (last?.role !== 'user') return 'WAITING_FOR_LEAF';
        return contentText(last.content).includes('LEAF_RESULT') ? [] : 'RESUMED';
      }
      if (!results.length) return agentCall({ subagent_type: 'owner', prompt: 'delegate', description: 'delegate', run_in_background: false });
      if (results.length === 1) return agentCall({ resume: 'owner', prompt: 'continue', description: 'resume', run_in_background: false });
      return results[1];
    },
  });
  expect(run.results[0]).toMatch(/without a final answer/i);
  expect(run.results[0]).not.toMatch(/WAITING_FOR_LEAF|partial output/i);
  expect(run.results[1]).toContain('RESUMED');
  expect(turns).toBe(4);
});
