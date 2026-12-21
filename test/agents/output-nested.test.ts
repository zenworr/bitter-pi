import { contentText } from '@earendil-works/pi-ai';
import { expect, it } from 'vitest';
import { agentCall, poll, receiptId, firstUserText, project, runPrintMode, toolResults } from './helpers/print-mode-runner.ts';

it('keeps a pre-notice answer separate and does not redeliver the notice on live resume', async () => {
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
        if (!results.length) return agentCall({ subagent_type: 'worker', prompt: 'leaf', description: 'leaf', notify: true });
        const last = ctx.messages.at(-1);
        if (last?.role !== 'user') return 'WAITING_FOR_LEAF';
        return contentText(last.content).includes('LEAF_RESULT') ? [] : 'RESUMED';
      }
      if (!results.length) return agentCall({ subagent_type: 'owner', prompt: 'delegate', description: 'delegate', notify: false });
      const waits = toolResults(ctx, 'wait');
      if (waits.length < results.length) return poll(results.at(-1)!);
      if (results.length === 1) return agentCall({ resume: receiptId(results[0]), prompt: 'continue', description: 'resume', notify: false });
      return waits[1];
    },
  });
  expect(run.waited[0]).toMatch(/without a final answer/i);
  const [failed] = JSON.parse(run.waited[0]).results;
  expect(failed).toMatchObject({ state: 'error', earlierAnswers: ['WAITING_FOR_LEAF'] });
  expect(failed.result).toBeUndefined();
  expect(run.waited[1]).not.toContain('WAITING_FOR_LEAF');
  expect(run.waited[1]).toContain('RESUMED');
  expect(turns).toBe(4);
});
