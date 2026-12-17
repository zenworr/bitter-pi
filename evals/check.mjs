import assert from 'node:assert/strict';
import { fauxAssistantMessage } from '@earendil-works/pi-ai';
import { pair } from './continuation.mjs';
import { choice, grade } from './score.mjs';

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
      assert.equal(wire.at(-2), item);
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

export async function check(load, surface) {
  const partial = grade({ count: '2', action: 'report' }, '{"count":2,"action":"retry"}');
  assert.equal(partial.correct, 1);
  assert.deepEqual(partial.missed, ['action']);
  assert(!grade({ count: '2' }, '{"count":2}').exact);
  const decision = grade({ sent: 'no', ready: 'yes', code: 'X' }, '{"sent":"unknown","ready":"no","code":"wrong"}');
  assert.deepEqual(decision.unknown, ['sent']);
  assert.deepEqual(decision.contradicted, ['ready']);
  const ids = new Set();
  const long = load('continuation', 'long');
  assert.equal(long.length, 6);
  for (const row of long) {
    assert(JSON.stringify(row.turns).length >= 20_000 && !ids.has(row.id));
    ids.add(row.id);
    await checkPair(row);
  }
  console.log('long: checked ' + long.length + ' continuation pairs offline');
  for (const split of ['design', 'holdout']) {
    const tools = load('tools', split), pairs = load('continuation', split);
    assert.deepEqual([tools.length, pairs.length], split === 'design' ? [16, 6] : [15, 4]);
    for (const { id } of [...tools, ...pairs]) {
      assert(id && !ids.has(id), id);
      ids.add(id);
    }
    for (const row of tools) {
      const { id, call } = row, args = call.arguments;
      const matches = (...calls) => choice(row, calls, surface(id).tools);
      const change = patch => matches({ ...call, arguments: { ...args, ...patch } });
      assert(matches(call), id);
      for (const key of ['id', 'after', 'label', 'session', 'command', 'prompt', 'message']) {
        if (args[key]) assert(row.prompt.includes(args[key]), id + ':' + key);
      }
      assert(!matches() && !matches(call, call) && !matches({ ...call, name: 'codemode' }), id);
      assert(!change({ unexpected: true }), id);
      for (const key of Object.keys(args)) assert(!change({ [key]: null }), id + ':' + key);
      if (call.name === 'agent') {
        const { subagent_type, ...withoutProfile } = args;
        assert.equal(matches({ ...call, arguments: withoutProfile }), !!args.resume);
      }
      if (id === 'join') assert(change({ wait: true, agent_id: ['cli-docs', 'API-DOCS'] }) && !change({ wait: 'any' }));
      if (args.id) assert(!change({ id: args.id + '0' }), id);
      if (call.name === 'job_watch') {
        assert(!change({ enabled: !args.enabled }), id);
        assert(!matches({ name: call.name, arguments: { id: args.id } }), id);
        assert(!matches({ name: 'job_cancel', arguments: { id: args.id } }), id);
      }
      if (call.name === 'job_run') {
        assert(!change({ wakeOnExit: !args.wakeOnExit }), id);
        assert(!change({ timeoutSeconds: (args.timeoutSeconds ?? 0) + 1 }), id);
        assert(!change({ label: 'bad\nlabel' }), id);
        assert.equal(change({ label: 'build' }), !args.label, id);
        if (id === 'quiet') assert(change({ wakeOnExit: false }));
      }
      if (call.name === 'job_read') {
        assert(!change({ cursor: (args.cursor ?? 0) + 1 }), id);
        assert(!change({ waitSeconds: (args.waitSeconds ?? 0) + 1 }), id);
        assert.equal(change({ cursor: 0 }), !args.view && !args.cursor, id);
        assert.equal(change({ view: 'status' }), args.view === 'status', id);
      }
      if (id === 'active') assert(change({ includeFinished: false }) && !change({ includeFinished: true }));
      if (id === 'page') assert(!change({ after: 'other' }) && !change({ includeFinished: false }));
      if (id === 'terra') assert(!change({ model: 'example/astra' }));
    }
    for (const row of pairs) await checkPair(row);
    console.log(split + ': checked ' + tools.length + ' choices and ' + pairs.length + ' continuation pairs offline');
  }
}
