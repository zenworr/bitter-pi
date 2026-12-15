import assert from 'node:assert/strict';
import { fauxAssistantMessage } from '@earendil-works/pi-ai';
import { pair } from './continuation.mjs';
import { choice, grade } from './score.mjs';

// Exercise native.ts down to the Responses payload hooks, without any provider.
async function checkPair(row) {
  const source = { provider: 'openai', api: 'openai-responses', id: 'fixture', contextWindow: 128000 };
  const reader = {}, prompts = [], item = { type: 'compaction', encrypted_content: 'fixture' };
  const answer = JSON.stringify(row.expected);
  assert(row.question.includes(Object.keys(row.expected).join(', ')));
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
    assert(!JSON.stringify(messages).includes(row.question));
    const input = messages.filter(m => m.role === 'user').map(m => ({ role: 'user',
      content: [{ type: 'input_text', text: m.content }] }));
    const wire = opts.onPayload({ input }, model).input;
    if (wire.at(-1).type === 'compaction_trigger') {
      assert(opts.maxTokens >= 20000);
      assert.equal(messages.length, row.turns.length + row.turns.filter(t => t.tool).length);
      opts.onProviderStreamEvent({ type: 'response.completed', response: { status: 'completed', output: [item] } }, model);
    } else {
      assert.equal(wire.at(-2), item);
      assert.equal(wire[0].content[0].text, row.turns[0].user);
      prompts.push(messages[0].content);
    }
    return fauxAssistantMessage('fixture summary');
  });
  assert.equal(new Set(prompts).size, 2);
  assert.equal(Object.values(scores).filter(s => s.exact).length, 1);
  assert.equal(Object.values(scores).filter(s => s.malformed).length, 1);
}

export async function check(load, surface) {
  const partial = grade({ count: '2', action: 'report' }, '{"count":2,"action":"retry"}');
  assert.equal(partial.correct, 1);
  assert.deepEqual(partial.missed, ['action']);
  assert(!grade({ count: '2' }, '{"count":2}').exact);
  const ids = new Set();
  for (const split of ['design', 'holdout']) {
    const tools = load('tools', split), pairs = load('continuation', split);
    assert.deepEqual([tools.length, pairs.length], split === 'design' ? [16, 6] : [15, 4]);
    for (const { id } of [...tools, ...pairs]) {
      assert(id && !ids.has(id), id);
      ids.add(id);
    }
    for (const row of tools) {
      const { id, call } = row;
      const matches = (...calls) => choice(row, calls, surface(id).tools);
      const change = patch => matches({ ...call, arguments: { ...call.arguments, ...patch } });
      assert(matches(call), id);
      for (const key of ['id', 'jobId', 'session', 'command', 'prompt', 'message']) {
        if (call.arguments[key]) assert(row.prompt.includes(call.arguments[key]), id + ':' + key);
      }
      assert(!matches() && !matches(call, call) && !matches({ ...call, name: 'codemode' }), id);
      assert(!change({ unexpected: true }), id);
      for (const key of Object.keys(call.arguments)) assert(!change({ [key]: null }), id + ':' + key);
      if (id === 'join') assert(change({ wait: true, agent_id: ['cli-docs', 'API-DOCS'] }) && !change({ wait: 'any' }));
      if (id === 'gate') assert(change({ filter: 'fromjson | booleans' }) && !change({ filter: 'fromjson // empty' }));
      if (id === 'code') assert(!change({ filter: '.exitCode != null' }));
      if (id === 'backlog') assert(!change({ filter: 'tonumber | . >= 8' }));
      if (id === 'terra') assert(!change({ model: 'example/astra' }));
    }
    for (const row of pairs) await checkPair(row);
    console.log(split + ': checked ' + tools.length + ' choices and ' + pairs.length + ' continuation pairs offline');
  }
}
