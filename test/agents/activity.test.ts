import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { fauxToolCall } from '@earendil-works/pi-ai';
import { SessionManager } from '@earendil-works/pi-coding-agent';
import { expect, it, onTestFinished, vi } from 'vitest';
import { collect, firstUserText, isSubagentContext, project, runPrintMode, start } from './helpers/print-mode-runner.ts';

const task = { subagent_type: 'general-purpose', prompt: 'Check the release', description: 'Review' };

it('tracks nested tool updates, then restores the still-running wrapper without writing progress to the parent', async () => {
  const workspace = project();
  const file = join(workspace.agentDir, 'review.mjs');
  writeFileSync(file, `export default pi => {
    for (const name of ['review', 'check']) pi.registerTool({
      name, label: name, description: name, parameters: { type: 'object', properties: {} },
      async execute(id, args, signal, update, ctx) {
        if (name === 'review') await ctx.executeTool('check', {});
        await globalThis.pauseReview(name, update);
        return { content: [{ type: 'text', text: 'ok' }], details: {} };
      },
    });
  }`);
  workspace.extensions(file);
  const nested = Promise.withResolvers<(update: object) => void>(), outer = Promise.withResolvers<void>();
  const finishCheck = Promise.withResolvers<void>(), finishReview = Promise.withResolvers<void>();
  vi.stubGlobal('pauseReview', (name: string, update: (result: object) => void) => {
    if (name === 'check') { nested.resolve(update); return finishCheck.promise; }
    outer.resolve(); return finishReview.promise;
  });
  onTestFinished(() => vi.unstubAllGlobals());
  const manager = SessionManager.create(workspace.cwd, workspace.sessionDir);
  const { parentSession: parent } = await runPrintMode({ workspace, sessionManager: manager, respond: ctx =>
    isSubagentContext(ctx) && ctx.messages.at(-1)?.role !== 'toolResult' ? fauxToolCall('review', {}, { id: '' }) : 'Done' });
  const { id } = await start(parent, task);
  try {
    const update = await nested.promise;
    const check = await collect(parent, id, 0), entries = manager.getEntryCount();
    expect(check).toMatchObject({ activity: 'tool', toolName: 'check' });
    await vi.waitFor(async () => {
      update({ content: [{ type: 'text', text: 'Still checking' }] });
      const current = await collect(parent, id, 0);
      expect(current.activityStartedAt).toBe(check.activityStartedAt);
      expect(current.lastProgressAt).toBeGreaterThan(check.lastProgressAt);
    });
    expect(manager.getEntryCount()).toBe(entries);
    finishCheck.resolve();
    await outer.promise;
    const review = await collect(parent, id, 0);
    expect(review).toMatchObject({ activity: 'tool', toolName: 'review' });
    expect(review.activityStartedAt).toBeLessThanOrEqual(check.activityStartedAt);
  } finally { finishCheck.resolve(); finishReview.resolve(); }
  const result = await collect(parent, id);
  expect(result).toMatchObject({ state: 'completed', result: 'Done' });
  expect(result.activity).toBeUndefined();
  for (const entry of manager.getEntries()) if (entry.type === 'custom' && entry.customType === 'subagents:record')
    expect(entry.data).not.toHaveProperty('lastProgressAt');
});

it('reports real compaction separately from the inference that follows it', async () => {
  const workspace = project();
  writeFileSync(join(workspace.agentDir, 'settings.json'), JSON.stringify({
    extensions: [fileURLToPath(new URL('../../extensions/session.ts', import.meta.url))], compaction: { enabled: false, keepRecentTokens: 1 },
  }));
  const summary = Promise.withResolvers<void>(), continuation = Promise.withResolvers<void>();
  const compact = Promise.withResolvers<string>(), reply = Promise.withResolvers<string>();
  let first = true;
  const { parentSession: parent } = await runPrintMode({ workspace, respond(ctx) {
    if (firstUserText(ctx).startsWith('# Conversation')) { summary.resolve(); return compact.promise; }
    if (!isSubagentContext(ctx)) return 'Ready';
    if (first) { first = false; return fauxToolCall('compact', {}); }
    continuation.resolve(); return reply.promise;
  } });
  const { id } = await start(parent, task);
  try {
    await summary.promise;
    const row = await collect(parent, id, 0);
    expect(row.activity).toBe('compacting');
    expect(row.toolName).toBeUndefined();
    compact.resolve('Summary of the review');
    await continuation.promise;
    expect(await collect(parent, id, 0)).toMatchObject({ activity: 'inference' });
  } finally { compact.resolve('Summary'); reply.resolve('Done'); }
  expect(await collect(parent, id)).toMatchObject({ result: 'Done' });
});
