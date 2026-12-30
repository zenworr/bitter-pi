import assert from 'node:assert/strict';
import test from 'node:test';
import { calculateCost } from '@earendil-works/pi-ai';
import { getBuiltinModel } from '@earendil-works/pi-ai/providers/all';
import { SessionManager } from '@earendil-works/pi-coding-agent';
import checkpoints from '../../src/checkpoints/index.ts';
import { checkpoint, compact, deferred, rejected, restore, route } from '../../src/checkpoints/native.ts';

const anthropic = getBuiltinModel('anthropic', 'claude-opus-5-5');
const shell = {
  type: 'compaction', content: null, encrypted_content: null, signature: 'signed',
  tool_changes: [{ type: 'tool_addition', tool: { type: 'tool_reference', name: 'read' } }],
};
const start = { type: 'content_block_start', index: 0, content_block: shell };
const delta = (content, index = 0) => ({
  type: 'content_block_delta', index, delta: { type: 'compaction_delta', content, encrypted_content: 'opaque' },
});

test('a compaction complaint must be an empty failure from the signed block’s route', () => {
  const saved = { native: route(anthropic), window: { block: shell } };
  const reply = {
    provider: anthropic.provider, api: anthropic.api, model: anthropic.id,
    stopReason: 'error', content: [], errorMessage: "Input tag 'compaction' does not match",
  };
  assert(rejected(reply, saved));
  for (const change of [
    { provider: 'other' }, { api: 'other' }, { model: 'other' }, { stopReason: 'stop' },
    { content: [{ type: 'text', text: 'Partial' }] }, { rawStopReason: 'compaction' },
  ]) assert.equal(rejected({ ...reply, ...change }, saved), false);
});

test('only a Claude Code payload without tools uses the declarations in the sent messages', () => {
  const claude = { ...anthropic, provider: 'claude-code', api: 'claude-code-stream-json' };
  const ctx = model => ({ model, modelRegistry: { getRegisteredNativeProvider: () => ({ supportsSignedCompaction: true }) } });
  const sent = [{ role: 'system', content: '', toolsAdded: [{ name: 'read' }] }];
  for (const [model, tools, messages, signed] of [
    [claude, undefined, sent, true],
    [claude, undefined, undefined, false],
    [claude, undefined, [...sent, { role: 'system', content: '', toolsRemoved: [{ name: 'read' }] }], false],
    [claude, [], sent, false],
    [anthropic, undefined, sent, false],
    [anthropic, ['read'], undefined, true],
  ]) {
    const block = { ...shell, content: 'Summary' };
    const saved = checkpoint({
      type: 'compaction', id: 'cut', timestamp: new Date(0).toISOString(), summary: 'Summary',
      details: { native: route(model), window: { block } },
    });
    const message = { role: 'user', content: [{ type: 'text', text: saved.text }] };
    const payload = {
      ...(model === claude ? { api: model.api, frames: [{ message }] } : { messages: [message] }),
      ...(tools && { tools }),
    };
    const keys = Object.keys(payload);
    assert.equal(!!restore(ctx(model), payload, model, saved, messages), signed);
    assert.equal(message.content[0].type, signed ? 'compaction' : 'text');
    if (model === claude) assert.deepEqual(Object.keys(payload), keys);
  }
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
  const result = await compact(pi, ctx, model, [], null, 0, { signal: new AbortController().signal, appendUsage: pi.appendUsage });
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

test('Checkpoints recovers the signed block and cumulative usage from Pi’s Anthropic stream', async () => {
  const { streamSimple } = await import('@earendil-works/pi-ai/api/anthropic-messages');
  const events = [
    { type: 'message_start', message: { id: 'test', model: anthropic.id, usage: {
      input_tokens: 5, output_tokens: 1, cache_read_input_tokens: 11, cache_creation_input_tokens: 20,
      cache_creation: { ephemeral_1h_input_tokens: 2 },
    } } },
    start, delta('valid'), { type: 'content_block_stop', index: 0 },
    { type: 'message_delta', delta: { stop_reason: 'compaction' },
      usage: { input_tokens: 0, output_tokens: 7, cache_read_input_tokens: null } },
    { type: 'message_stop' },
  ];
  const sse = events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join('');
  const ctx = {
    sessionManager: { getSessionId: () => 'test' },
    modelRegistry: {
      streamSimple: (model, context, opts) => streamSimple(model, context, {
        ...opts, apiKey: 'offline', fetch: async () => new Response(sse, { headers: { 'content-type': 'text/event-stream' } }),
      }),
    },
  };
  const charges = [];
  const result = await compact({ getSettings: () => ({}) }, ctx, anthropic, [
    { role: 'user', content: 'Summarize this.', timestamp: 0 },
  ], null, 0, { signal: new AbortController().signal, appendUsage: entry => charges.push(entry.usage) });
  assert.deepEqual(result.details.window.block, { ...shell, content: 'valid', encrypted_content: 'opaque' });
  const expected = { input: 0, output: 7, cacheRead: 11, cacheWrite: 20, cacheWrite1h: 2, totalTokens: 38, cost: {} };
  calculateCost(anthropic, expected);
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
  // The parser returns message_start counts when the stop reason is compaction.
  const { charges, result } = await run(events, { ...base, input: 2, output: 1, totalTokens: 63 });
  assert.deepEqual(result.details.window.block, complete);
  assert.deepEqual(charges, [expected]);

  const claude = { ...anthropic, provider: 'claude-code', api: 'claude-code-stream-json' };
  const reported = { ...expected, cost: { ...expected.cost, totalFromProvider: true } };
  assert.deepEqual((await run(events, structuredClone(reported), claude)).charges, [reported]);
});

function replay(model) {
  const hooks = {};
  checkpoints({ on: (name, handler) => { hooks[name] = handler; } });
  const sm = SessionManager.inMemory('/offline');
  const old = sm.appendMessage({ role: 'user', content: 'old', timestamp: 0 });
  const kept = sm.appendMessage({ role: 'user', content: 'kept', timestamp: 1 });
  let reads = 0, aborted = false;
  const ctx = {
    model, ui: { notify() {} }, abort() { aborted = true; },
    sessionManager: {
      getLeafId: () => sm.getLeafId(), getLeafEntry: () => sm.getLeafEntry(),
      getEntry(id) { reads++; return sm.getEntry(id); },
    },
  };
  const prepare = async () => {
    aborted = false;
    hooks.turn_start({}, ctx);
    await hooks.context_with_system(sm.buildSessionContext(), ctx);
  };
  return {
    sm, old, kept, prepare, reads: () => reads, aborted: () => aborted,
    send: payload => hooks.before_provider_request({ payload }, ctx),
  };
}

test('edits on plain branches stay incremental, but a new native boundary is always checked', async () => {
  const { sm, old, kept, prepare, reads, aborted } = replay(anthropic);
  for (const compacted of [false, true]) {
    if (compacted) sm.appendCompaction('plain', kept, 100);
    for (let i = 0; i < 50; i++) sm.appendCustomEntry('status', i);
    await prepare();
    const before = reads();
    sm.appendContextEdit(old, null);
    await prepare();
    assert.equal(aborted(), false);
    assert(reads() - before <= 1, `walked ${reads() - before} parents after one edit`);
  }
  sm.appendCompaction('signed', kept, 100, {
    native: route(anthropic), window: { block: { ...shell, content: 'signed' } },
  });
  sm.appendContextEdit(old, null);
  await prepare();
  assert(aborted());
});

test('encrypted replay stops malformed or read-only replacement payloads instead of throwing through Pi', async () => {
  const model = { ...anthropic, api: 'openai-responses', provider: 'openai' };
  const item = { type: 'compaction', encrypted_content: 'encrypted' };
  const { sm, kept, prepare, send, aborted } = replay(model);
  sm.appendCompaction(deferred, kept, 100, { native: route(model), window: { item, users: [] } });
  const { text } = checkpoint(sm.getLeafEntry());
  const marker = { role: 'user', content: [{ type: 'input_text', text }] };
  const prefix = [{ role: 'developer', content: 'sys' }, { role: 'user', content: 'extra' }];
  const reasoning = { type: 'reasoning', encrypted_content: 'retained' };
  const payload = { input: [...prefix, marker, reasoning] };
  await prepare();
  assert.equal(send(payload), payload);
  assert.deepEqual(payload.input, [...prefix, item, reasoning]);
  assert(!aborted());

  for (const input of ['string', [null], [{ role: 'user' }], [{ role: 'user', content: [null] }], Object.freeze([marker])]) {
    await prepare();
    send({ input });
    assert(aborted());
  }
});
