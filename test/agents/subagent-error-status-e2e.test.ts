import { fileURLToPath } from 'node:url';
import { fauxAssistantMessage, fauxText, fauxToolCall } from '@earendil-works/pi-ai';
import { expect, it } from 'vitest';
import { agentCall, delegate, project, runPrintMode, toolResults } from './helpers/print-mode-runner.ts';

const fatal = 'invalid request: provider rejected the prompt';
const failure = () => fauxAssistantMessage([], { stopReason: 'error', errorMessage: fatal });
const work = agentCall({ prompt: 'Do work.', description: 'doomed', run_in_background: false });

it('reports a provider failure with no content instead of an empty success', async () => {
  const run = await runPrintMode({ respond: delegate(work, failure) });
  expect(run.results[0]).toContain(fatal);
  expect(run.results[0]).not.toContain('No output.');
});

it('labels earlier output as partial and puts the final failure first', async () => {
  const run = await runPrintMode({
    respond: delegate(work, ctx => toolResults(ctx, 'bash').length ? failure() : [
      fauxText('EARLIER-PARTIAL-TEXT'), fauxToolCall('bash', { command: 'echo hi' }),
    ]),
  });
  const [result] = run.results;
  expect(result).toContain(fatal);
  expect(result).toMatch(/partial output/i);
  expect(result).toContain('EARLIER-PARTIAL-TEXT');
  expect(result.indexOf(fatal)).toBeLessThan(result.indexOf('EARLIER-PARTIAL-TEXT'));
});

it('omits the partial output section if no earlier turn produced text', async () => {
  const run = await runPrintMode({ respond: delegate(work, failure) });
  expect(run.results[0]).toContain(fatal);
  expect(run.results[0]).not.toMatch(/partial output/i);
});

it('reports ctx.abort() from an extension inside the child', async () => {
  const workspace = project();
  const guard = fileURLToPath(new URL('./fixtures/e2e-abort-guard-ext.mjs', import.meta.url));
  workspace.profile('guarded', 'tools: read\nextensions: ' + guard);
  const call = agentCall({ subagent_type: 'guarded', prompt: 'Do work.', description: 'guarded', run_in_background: false });
  const run = await runPrintMode({ workspace, respond: delegate(call, () => 'SHOULD-NEVER-ARRIVE') });
  expect(run.results[0]).toMatch(/(?:request|operation) was aborted/i);
  expect(run.results[0]).not.toMatch(/Status: completed/i);
  expect(run.results[0]).not.toContain('SHOULD-NEVER-ARRIVE');
  expect(run.results[0]).not.toContain('No output.');
});
