import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { fauxAssistantMessage, fauxText, fauxThinking, fauxToolCall } from '@earendil-works/pi-ai';
import { expect, it } from 'vitest';
import { agentCall, delegate, project, runPrintMode, toolResults } from './helpers/print-mode-runner.ts';

const fatal = 'invalid request: provider rejected the prompt';
const failure = () => fauxAssistantMessage([], { stopReason: 'error', errorMessage: fatal });
const work = agentCall({ prompt: 'Do work.', description: 'doomed', run_in_background: false });
const read = () => fauxToolCall('read', { path: '.pi/subagents.json' });

function saved(run: Awaited<ReturnType<typeof runPrintMode>>) {
  return run.parentSession.sessionManager.getBranch().flatMap(e =>
    e.type === 'custom' && e.customType === 'subagents:record' ? [e.data] : []).at(-1);
}

it('reports a provider failure with no content instead of an empty success', async () => {
  const run = await runPrintMode({ respond: delegate(work, failure) });
  expect(run.results[0]).toContain(fatal);
  expect(run.results[0]).not.toMatch(/No output\.|partial output/i);
});

it('labels earlier output as partial and puts the final failure first', async () => {
  const run = await runPrintMode({
    respond: delegate(work, ctx => {
      const reads = toolResults(ctx, 'read');
      if (!reads.length) return [fauxText('EARLIER-PARTIAL-TEXT'), read()];
      if (reads.length === 1) return read();
      return failure();
    }),
  });
  const [result] = run.results;
  expect(result).toContain(fatal);
  expect(result).toMatch(/partial output/i);
  expect(result).toContain('EARLIER-PARTIAL-TEXT');
  expect(result.indexOf(fatal)).toBeLessThan(result.indexOf('EARLIER-PARTIAL-TEXT'));
  expect(saved(run)).toMatchObject({ status: 'error', partial: true, error: fatal, result: 'EARLIER-PARTIAL-TEXT' });
});

it('reports a blank stop without inventing a result', async () => {
  const run = await runPrintMode({ respond: delegate(work, () => [fauxThinking('PRIVATE'), fauxText('  ')]) });
  expect(saved(run)).toMatchObject({ status: 'error', modelStopReason: 'stop', result: undefined });
  expect(run.results[0]).toMatch(/without a final answer/i);
  expect(run.results[0]).not.toMatch(/partial output|PRIVATE/i);
});

it('does not substitute earlier progress for an empty final stop', async () => {
  const run = await runPrintMode({
    respond: delegate(work, ctx => toolResults(ctx, 'read').length ? [] : [fauxText('PROGRESS'), read()]),
  });
  expect(saved(run)).toMatchObject({ status: 'error', modelStopReason: 'stop', result: undefined });
  expect(run.results[0]).toMatch(/without a final answer/i);
  expect(run.results[0]).not.toMatch(/PROGRESS|partial output/i);
});

it.each(['length', 'error'] as const)('prefers partial text from the failing turn on %s', async stopReason => {
  const run = await runPrintMode({
    respond: delegate(work, ctx => toolResults(ctx, 'read').length
      ? fauxAssistantMessage('LATEST', { stopReason, errorMessage: stopReason === 'error' ? fatal : undefined })
      : [fauxText('PROGRESS'), read()]),
  });
  expect(saved(run)).toMatchObject({ status: 'error', modelStopReason: stopReason, result: 'LATEST', partial: true });
  expect(run.results[0]).not.toContain('PROGRESS');
  expect(run.results[0]).toMatch(/Partial output/i);
  expect(run.results[0]).toContain(stopReason === 'error' ? fatal : 'token limit');
});

it('keeps only the final answer after tool progress', async () => {
  const run = await runPrintMode({
    respond: delegate(work, ctx => toolResults(ctx, 'read').length ? 'FINAL' : [fauxText('PROGRESS'), read()]),
  });
  expect(saved(run)).toMatchObject({ status: 'completed', result: 'FINAL', partial: undefined, error: undefined });
  expect(run.results[0]).not.toMatch(/PROGRESS|partial output/i);
});

it('fails a toolUse stop with no tool result', async () => {
  const run = await runPrintMode({ respond: delegate(work, () => fauxAssistantMessage('PROGRESS', { stopReason: 'toolUse' })) });
  expect(saved(run)).toMatchObject({ status: 'error', modelStopReason: 'toolUse', result: 'PROGRESS', partial: true });
  expect(run.results[0]).toMatch(/before the tool returned a result/i);
});

it('does not treat a terminating tool result as an assistant answer', async () => {
  const workspace = project();
  const guard = join(workspace.agentDir, 'terminate.mjs');
  writeFileSync(guard, `export default pi => pi.on('tool_call', () => ({ block: true, terminate: true, reason: 'denied' }));`);
  workspace.extensions(guard);
  workspace.profile('guarded', 'tools: read\nextensions: true');
  const call = agentCall({ subagent_type: 'guarded', prompt: 'Do work.', description: 'guarded', run_in_background: false });
  const run = await runPrintMode({ workspace, respond: delegate(call, () => [fauxText('ABOUT_TO_READ'), read()]) });
  expect(saved(run)).toMatchObject({ status: 'error', modelStopReason: 'toolUse', result: 'ABOUT_TO_READ', partial: true });
  expect(run.modelCalls).toBe(3);
});

it('reports ctx.abort() from an extension inside the child', async () => {
  const workspace = project();
  const guard = fileURLToPath(new URL('./fixtures/e2e-abort-guard-ext.mjs', import.meta.url));
  workspace.extensions(guard);
  workspace.profile('guarded', 'tools: read\nextensions: true');
  const call = agentCall({ subagent_type: 'guarded', prompt: 'Do work.', description: 'guarded', run_in_background: false });
  const run = await runPrintMode({ workspace, respond: delegate(call, () => 'SHOULD-NEVER-ARRIVE') });
  expect(run.results[0]).toMatch(/(?:request|operation) was aborted/i);
  expect(run.results[0]).not.toMatch(/Status: completed/i);
  expect(run.results[0]).not.toContain('SHOULD-NEVER-ARRIVE');
  expect(run.results[0]).not.toContain('No output.');
});
