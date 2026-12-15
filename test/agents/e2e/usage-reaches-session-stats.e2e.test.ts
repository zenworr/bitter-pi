import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createAssistantMessageEventStream, fauxAssistantMessage, fauxProvider, fauxToolCall } from '@earendil-works/pi-ai';
import type { AgentSession } from '@earendil-works/pi-coding-agent';
import { expect, it } from 'vitest';
import { agentCall, project, runPrintMode, toolResults } from '../helpers/print-mode-runner.ts';

const charges = [
  { input: 1000, output: 400, cacheWrite: 100, cacheRead: 9000, totalTokens: 10_500,
    cost: { input: 0.003, output: 0.008, cacheWrite: 0.0004, cacheRead: 0.0009, total: 0.0123 } },
  { input: 2000, output: 600, cacheWrite: 200, cacheRead: 18_000, totalTokens: 20_800,
    cost: { input: 0.002, output: 0.003, cacheWrite: 0.0009, cacheRead: 0.0018, total: 0.0077 } },
];

it.each([true, false])('accounts for child turns outside parent context (reportUsage: %s)', async reportUsage => {
  const workspace = project({ reportUsage, rememberAgents: false });
  workspace.profile('meter', 'model: metered/reader\ntools: read\nextensions: false');
  writeFileSync(join(workspace.cwd, 'input.txt'), 'metered answer');
  const call = agentCall({ subagent_type: 'meter', description: 'read', prompt: 'Read input.txt.', run_in_background: false });
  const snapshots: ReturnType<AgentSession['getSessionStats']>[] = [];
  const run = await runPrintMode({
    workspace,
    respond: ctx => toolResults(ctx)[0] ?? call,
    async duringTurn(parent) {
      // The stock faux stream estimates tokens and always reports zero cost. Supply
      // fixed usage at the provider boundary, not by inserting parent entries.
      const model = fauxProvider({ provider: 'metered', models: [{ id: 'reader' }] }).getModel();
      parent.modelRuntime.registerProvider(model.provider, {
        api: model.api, apiKey: 'offline', baseUrl: model.baseUrl, models: [model],
        streamSimple(_, ctx) {
          snapshots.push(parent.getSessionStats());
          const answer = toolResults(ctx, 'read')[0];
          const reason = answer === undefined ? 'toolUse' : 'stop';
          const message = {
            ...fauxAssistantMessage(answer ?? fauxToolCall('read', { path: 'input.txt' }), { stopReason: reason }),
            api: model.api, provider: model.provider, model: model.id, usage: charges[snapshots.length - 1],
          };
          const stream = createAssistantMessageEventStream();
          stream.push({ type: 'start', partial: message });
          stream.push({ type: 'done', reason, message });
          stream.end();
          return stream;
        },
      });
    },
  });
  expect(run.responseText).toContain('metered answer');
  expect(snapshots).toHaveLength(2);
  const [before, between] = snapshots;
  // Native appendUsage is visible even before Agent returns, without adding
  // anything to the parent's transcript or consuming its context window.
  expect(between.tokens.total - before.tokens.total).toBe(reportUsage ? 10_500 : 0);
  expect(before.contextUsage?.percent).toBeGreaterThan(0);
  expect(between.contextUsage).toEqual(before.contextUsage);
  expect(between.totalMessages).toBe(before.totalMessages);

  const parent = run.parentSession;
  const entries = parent.sessionManager.getBranch().filter(e => e.type === 'usage');
  expect(entries).toMatchObject(reportUsage ? charges.map(usage => ({
    kind: 'subagent', provider: 'metered', model: 'reader', note: 'meter', usage,
  })) : []);

  // Subtract only the parent's final reply. A duplicate charge on the Agent
  // tool result, or a dropped cache component, must change these deltas.
  const last = parent.messages.at(-1);
  if (last?.role !== 'assistant') throw Error('Missing final parent reply');
  const after = parent.getSessionStats();
  const expected = { input: 3000, output: 1000, cacheWrite: 300, cacheRead: 27_000, total: 31_300 };
  for (const key of ['input', 'output', 'cacheWrite', 'cacheRead', 'total'] as const) {
    const own = last.usage[key === 'total' ? 'totalTokens' : key];
    expect(after.tokens[key] - before.tokens[key] - own, key).toBe(reportUsage ? expected[key] : 0);
  }
  expect(after.cost - before.cost - last.usage.cost.total).toBeCloseTo(reportUsage ? 0.02 : 0, 10);
});
