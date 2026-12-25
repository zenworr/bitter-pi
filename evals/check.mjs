import assert from 'node:assert/strict';
import { fauxAssistantMessage } from '@earendil-works/pi-ai';
import { pair } from './continuation.mjs';
import { grade } from './score.mjs';

// Exercise native.ts down to the Responses payload hooks, without any provider.
async function checkPair(row) {
  const source = { provider: 'openai', api: 'openai-responses', id: 'fixture', contextWindow: 128000 };
  const reader = {}, prompts = [], item = { type: 'compaction', encrypted_content: 'fixture' };
  const answer = JSON.stringify(row.expected);
  const keys = Object.keys(row.expected);
  assert(row.question.includes(keys.join(', ')) || keys.every(k => row.question.includes(k + ':')));
  for (const key of keys) {
    const changed = grade(row.expected, JSON.stringify({ ...row.expected, [key]: null }));
    assert.deepEqual(changed.missed, [key]);
  }
  assert.equal(grade(row.expected, '[]').malformed, true);
  assert.equal(grade(row.expected, JSON.stringify({ ...row.expected, extra: true })).exact, false);
  assert.equal(grade(row.expected, '{}').correct, 0);
  const scores = await pair(row, source, reader, async (model, { messages, tools }, opts) => {
    assert(!tools && opts.signal);
    if (model === reader) {
      assert.equal(messages.length, 1);
      assert(messages[0].content.endsWith(row.question) && messages[0].content.includes('fixture summary'));
      return fauxAssistantMessage(prompts.length === 1 ? answer : 'not JSON');
    }
    assert.equal(model, source);
    assert(!JSON.stringify(messages).includes(row.question));
    const input = messages.filter(m => m.role === 'user').map(m => ({ role: 'user',
      content: [{ type: 'input_text', text: m.content }] }));
    const wire = opts.onPayload({ input }, model).input;
    if (wire.at(-1).type === 'compaction_trigger') {
      assert(opts.maxTokens >= 20000);
      assert.equal(messages.length, row.turns.length + row.turns.filter(t => t.tool).length);
      opts.onProviderStreamEvent({ type: 'response.completed', response: { status: 'completed', output: [item] } }, model);
    } else {
      assert.deepEqual(wire.at(-2), item);
      assert.notEqual(wire.at(-2), item); // Request hooks must not mutate the retained checkpoint.
      assert.equal(wire[0].content[0].text, row.turns[0].user);
      prompts.push(messages[0].content);
    }
    return { ...fauxAssistantMessage('fixture summary'), provider: model.provider, api: model.api, model: model.id };
  });
  assert.equal(new Set(prompts).size, 2);
  if (row.comparator) assert(prompts.includes(row.comparator));
  assert.equal(Object.values(scores).filter(s => s.exact).length, 1);
  assert.equal(Object.values(scores).filter(s => s.malformed).length, 1);
}

export async function check(load) {
  const partial = grade({ count: '2', action: 'report' }, '{"count":2,"action":"retry"}');
  assert.equal(partial.correct, 1);
  assert.deepEqual(partial.missed, ['action']);
  assert(!grade({ count: '2' }, '{"count":2}').exact);
  const decision = grade({ sent: 'no', ready: 'yes', code: 'X' }, '{"sent":"unknown","ready":"no","code":"wrong"}');
  assert.deepEqual(decision.unknown, ['sent']);
  assert.deepEqual(decision.contradicted, ['ready']);
  const ids = new Set();
  for (const [split, count] of [['design', 6], ['holdout', 4], ['long', 6]]) {
    const pairs = load(split);
    assert.equal(pairs.length, count);
    for (const row of pairs) {
      assert(row.id && !ids.has(row.id), row.id);
      ids.add(row.id);
      if (split === 'long') assert(JSON.stringify(row.turns).length >= 20_000);
      await checkPair(row);
    }
    console.log(split + ': checked ' + pairs.length + ' continuation pairs offline');
  }
}
