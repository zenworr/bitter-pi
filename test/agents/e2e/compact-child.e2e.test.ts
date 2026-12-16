import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { fauxToolCall } from '@earendil-works/pi-ai';
import { expect, it } from 'vitest';
import { agentCall, firstUserText, isSubagentContext, project, runPrintMode, toolResults, tools } from '../helpers/print-mode-runner.ts';

it('foreground Agent returns the delayed final answer after session_compact', async () => {
  const workspace = project({ rememberAgents: false });
  const extension = fileURLToPath(new URL('../../../extensions/session.ts', import.meta.url));
  workspace.profile('worker', `extensions: ${extension}\ntools: read`);
  // Cut inside the child's first turn so even a fresh child gets a real Pi summary.
  writeFileSync(join(workspace.agentDir, 'settings.json'), JSON.stringify({
    compaction: { enabled: false, keepRecentTokens: 1 },
  }));
  const call = agentCall({ subagent_type: 'worker', prompt: 'Investigate Z71.', description: 'review', run_in_background: false });
  const final = 'Delayed child answer X203';
  const requests: string[] = [];
  const run = await runPrintMode({
    workspace, timeoutMs: 10000,
    async respond(ctx) {
      const input = firstUserText(ctx);
      if (input.startsWith('# Conversation')) {
        requests.push('summary');
        return 'Archived child context';
      }
      if (!isSubagentContext(ctx)) return toolResults(ctx)[0] ?? call;
      if (!requests.length && tools(ctx).includes('session_compact')) {
        requests.push('compact');
        return fauxToolCall('session_compact', {});
      }
      requests.push(input.includes('Archived child context') ? 'resumed' : 'missing summary');
      // Neither the child nor the parent gets a host-provided idle drain.
      await setImmediate();
      return final;
    },
  });
  expect(run.results).toHaveLength(1);
  expect(run.results[0]).toContain(final);
  expect(run.results[0]).toContain('Status: completed');
  expect(run.responseText).toContain(final);
  expect(requests).toEqual(['compact', 'summary', 'resumed']);
  const entries = run.parentSession.sessionManager.getEntries();
  const record = entries.findLast(e => e.type === 'custom' && e.customType === 'subagents:record');
  if (record?.type !== 'custom') throw Error('Missing child record');
  const { id } = record.data as { id: string };
  const { session } = run.manager.getRecord(id) as { session: typeof run.parentSession };
  const summary = session.sessionManager.getEntries().find(e => e.type === 'compaction');
  expect(summary?.usage?.totalTokens).toBeGreaterThan(0);
  const { total: totalTokens, ...tokens } = session.getSessionStats().tokens;
  const usage = { ...tokens, totalTokens };
  expect(record.data).toMatchObject({ ownUsage: usage, usage });
  expect(entries.filter(e => e.type === 'usage')).toMatchObject([{ kind: 'subagent', provider: 'faux', model: 'faux-1', usage }]);
});
