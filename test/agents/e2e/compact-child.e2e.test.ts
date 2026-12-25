import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { fauxToolCall } from '@earendil-works/pi-ai';
import { SessionManager } from '@earendil-works/pi-coding-agent';
import { expect, it } from 'vitest';
import { relay, agentCall, firstUserText, isSubagentContext, project, runPrintMode, tools } from '../helpers/print-mode-runner.ts';

it.each([false, true])('an agent returns the delayed final answer after compact (revision: %s)', async revise => {
  const workspace = project();
  const extension = fileURLToPath(new URL('../../../extensions/session.ts', import.meta.url));
  workspace.profile('worker', 'tools: read');
  const extensions = [extension];
  if (revise) {
    const hook = join(workspace.agentDir, 'revise.mjs');
    writeFileSync(hook, `export default pi => {
      let settled = 0;
      pi.on('agent_settled', async () => {
        if (++settled !== 2) return;
        await new Promise(resolve => setImmediate(resolve));
        pi.sendUserMessage('Please revise.');
      });
    }`);
    extensions.push(hook);
  }
  // Cut inside the child's first turn so even a fresh child gets a real Pi summary.
  writeFileSync(join(workspace.agentDir, 'settings.json'), JSON.stringify({
    extensions, compaction: { enabled: false, keepRecentTokens: 1 },
  }));
  const call = agentCall({ subagent_type: 'worker', prompt: 'Investigate Z71.', description: 'review', notify: false });
  const first = 'Delayed child answer X203';
  const final = revise ? 'Revised answer X204' : first;
  const requests: string[] = [];
  const run = await runPrintMode({
    workspace, sessionManager: SessionManager.create(workspace.cwd, workspace.sessionDir), timeoutMs: 10000,
    async respond(ctx) {
      const input = firstUserText(ctx);
      if (input.startsWith('# Conversation')) {
        requests.push('summary');
        return 'Archived child context';
      }
      if (!isSubagentContext(ctx)) return relay(ctx,call);
      if (!requests.length && tools(ctx).includes('compact')) {
        requests.push('compact');
        return fauxToolCall('compact', {});
      }
      await setImmediate();
      if (JSON.stringify(ctx.messages.at(-1)).includes('Please revise.')) {
        requests.push('revision');
        return final;
      }
      requests.push(input.includes('Archived child context') ? 'resumed' : 'missing summary');
      return first;
    },
  });
  expect(run.results).toHaveLength(1);
  const answer = { result: final, ...(revise ? { earlierAnswers: [first] } : {}) };
  expect(JSON.parse(run.waited[0]).results).toMatchObject([{ state: 'completed', ...answer }]);
  expect(run.responseText).toContain(final);
  expect(requests).toEqual(['compact', 'summary', 'resumed', ...(revise ? ['revision'] : [])]);
  const entries = run.parentSession.sessionManager.getEntries();
  const record = entries.findLast(e => e.type === 'custom' && e.customType === 'subagents:record');
  if (record?.type !== 'custom') throw Error('Missing child record');
  const saved = SessionManager.open((record.data as { sessionFile: string }).sessionFile).getEntries();
  const summary = saved.find(e => e.type === 'compaction');
  expect(summary?.usage?.totalTokens).toBeGreaterThan(0);
  const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 };
  for (const e of saved) {
    const u = e.type === 'message' && 'usage' in e.message ? e.message.usage : 'usage' in e ? e.usage : undefined;
    if (u) for (const key of Object.keys(usage) as (keyof typeof usage)[]) usage[key] += u[key];
  }
  expect(record.data).toMatchObject({ ...answer, ownUsage: usage, usage });
  expect(entries.filter(e => e.type === 'usage')).toMatchObject([{ kind: 'subagent', provider: 'faux', model: 'faux-1', usage }]);
});
