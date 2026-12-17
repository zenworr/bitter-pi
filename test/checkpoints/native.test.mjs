import assert from 'node:assert/strict';
import test from 'node:test';
import { calculateCost } from '@earendil-works/pi-ai';
import { getBuiltinModel } from '@earendil-works/pi-ai/providers/all';
import { compact, deferred } from '../../src/checkpoints/native.ts';

const anthropic = getBuiltinModel('anthropic', 'claude-opus-5-5');
const shell = {
  type: 'compaction', content: null, encrypted_content: null, signature: 'signed',
  tool_changes: [{ type: 'tool_addition', tool: { type: 'tool_reference', name: 'read' } }],
};
const start = { type: 'content_block_start', index: 0, content_block: shell };
const delta = (content, index = 0) => ({
  type: 'content_block_delta', index, delta: { type: 'compaction_delta', content, encrypted_content: 'opaque' },
});

// Feed raw events alongside the top-level usage Pi exposes on its final message.
async function run(events, usage, model = anthropic) {
  const charges = [];
  const pi = { getSettings: () => ({}), appendUsage: (entry) => charges.push(entry.usage) };
  const ctx = {
    sessionManager: { getSessionId: () => 'test' },
    modelRegistry: {
      streamSimple: (target, context, opts) => ({
        async result() {
          for (const event of events) await opts.onProviderStreamEvent(event, target);
          return {
            provider: target.provider, api: target.api, model: target.id, stopReason: 'error', rawStopReason: 'compaction',
            usage: usage ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: {} },
          };
        },
      }),
    },
  };
  const result = await compact(pi, ctx, model, [], null, 0, new AbortController().signal);
  return { result, charges };
}

test('Anthropic fills the signed shell from the matching compaction delta verbatim', async () => {
  const content = '  Keep the exact handoff.\n';
  const { result } = await run([start, delta(content), delta('wrong block', 1), { type: 'content_block_stop', index: 0 }]);
  assert.equal(result.summary, content);
  assert.deepEqual(result.details.window.block, { ...shell, content, encrypted_content: 'opaque' });
  assert.equal(shell.content, null);
});

test('Anthropic does not save a failed or unsigned compaction', async () => {
  for (const content of [null, '   ', deferred]) assert.equal((await run([start, delta(content)])).result, undefined);
  const unsigned = { ...start, content_block: { ...shell, signature: null } };
  assert.equal((await run([unsigned, delta('unsigned')])).result, undefined);
});

test('a partial cumulative delta corrects stale counts without clearing omitted or null fields', async () => {
  const usage = { input: 5, output: 1, cacheRead: 11, cacheWrite: 20, cacheWrite1h: 2, totalTokens: 37, cost: {} };
  const expected = { ...usage, input: 0, output: 7, totalTokens: 38, cost: {} };
  calculateCost(anthropic, expected);
  const { charges } = await run([start, delta('valid'), {
    type: 'message_delta', delta: { stop_reason: 'compaction' },
    usage: { input_tokens: 0, output_tokens: 7, cache_read_input_tokens: null },
  }], usage);
  assert.deepEqual(charges, [expected]);
});

test('only direct Anthropic adds compaction iterations to nonzero message usage', async () => {
  const message = { input_tokens: 23, output_tokens: 4, cache_read_input_tokens: 50, cache_creation_input_tokens: 10 };
  const iterations = [
    { type: 'message', ...message, cache_creation: { ephemeral_1h_input_tokens: 4, ephemeral_5m_input_tokens: 6 } },
    {
      type: 'compaction', input_tokens: 7, output_tokens: 2, cache_read_input_tokens: 100,
      cache_creation_input_tokens: 20, cache_creation: { ephemeral_1h_input_tokens: 6, ephemeral_5m_input_tokens: 14 },
    },
  ];
  const complete = { ...shell, content: 'complete start' };
  const events = [
    { ...start, content_block: complete },
    { type: 'content_block_stop', index: 0 },
    { type: 'message_delta', delta: { stop_reason: 'compaction' }, usage: { ...message, iterations } },
  ];
  const base = { input: 23, output: 4, cacheRead: 50, cacheWrite: 10, cacheWrite1h: 4, totalTokens: 87, cost: {} };
  calculateCost(anthropic, base);
  const expected = { input: 30, output: 6, cacheRead: 150, cacheWrite: 30, cacheWrite1h: 10, totalTokens: 216, cost: {} };
  calculateCost(anthropic, expected);
  // Pi 1.10 sees the compaction stop before applying the cumulative message delta.
  const { charges, result } = await run(events, { ...base, input: 2, output: 1, totalTokens: 63 });
  assert.deepEqual(result.details.window.block, complete);
  assert.deepEqual(charges, [expected]);

  const claude = { ...anthropic, provider: 'claude-code', api: 'claude-code-stream-json' };
  const reported = { ...expected, cost: { ...expected.cost, totalFromProvider: true } };
  assert.deepEqual((await run(events, structuredClone(reported), claude)).charges, [reported]);
});
