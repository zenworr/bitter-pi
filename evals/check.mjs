import assert from 'node:assert/strict';
import { fauxAssistantMessage } from '@earendil-works/pi-ai';
import { pair } from './continuation.mjs';
import { choice, grade, scoreChoice } from './score.mjs';
import { allowedFilter } from './watch.mjs';

// Counterexamples should fail for behavior, not just for unfamiliar syntax.
const filters = {
  gate: {
    match: ['fromjson | booleans', 'try fromjson catch empty', 'fromjson? | select(. == true or . == false)',
      'try (fromjson | booleans) catch empty'],
    mismatch: ['.', 'fromjson // empty', 'fromjson | select(.)', 'fromjson | . != null', 'tonumber'],
  },
  code: {
    match: ['.["exitCode"] // empty', 'select(.exitCode | numbers) | .exitCode',
      'select(.state == "finished") | .exitCode?', 'if (.exitCode | type) == "number" then .exitCode else null end'],
    mismatch: ['.exitCode != null', '.exitCode // 0', '.exitCode | select(. > 0)', 'select(.exitCode != null)',
      'select(.state == "finished") | (.exitCode // 0)', '.exitCode | select(. < 255)'],
  },
  backlog: {
    match: ['select(fromjson > 7) | fromjson', 'if 8 <= fromjson then fromjson else empty end'],
    mismatch: ['fromjson | . >= 8', 'select(fromjson >= 8)', 'fromjson | select(. > 8)',
      'fromjson | select(. >= 7)', 'fromjson | select(. == 8)', 'fromjson | select(. < 100 and . >= 8)'],
  },
};

function checkFilter(row, tools) {
  const { id, call } = row;
  const score = filter => scoreChoice(row, [{ ...call, arguments: { ...call.arguments, filter } }], tools);
  for (const [status, variants] of Object.entries(filters[id])) {
    for (const filter of variants) assert.deepEqual(score(filter), { exact: status === 'match', filter: status }, id + ': ' + filter);
  }
  const { filter, ...args } = call.arguments;
  assert(score(filter.padEnd(512)).exact);
  for (const rejected of ['fromjson |', 'fromjson, empty', 'env', 'recurse', 'input', '"\\(env)"',
    'if true then . else env end', filter + ' # comment', filter.padEnd(513), '('.repeat(32) + filter + ')'.repeat(32)]) {
    assert.deepEqual(score(rejected), { exact: false, filter: 'unsupported' }, rejected);
  }
  assert.deepEqual(scoreChoice(row, [{ ...call, arguments: args }], tools), { exact: false, filter: 'missing' });
}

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
  if (row.comparator) assert(prompts.includes(row.comparator));
  assert.equal(Object.values(scores).filter(s => s.exact).length, 1);
  assert.equal(Object.values(scores).filter(s => s.malformed).length, 1);
}

export async function check(load, surface) {
  // Test the lexical boundary itself: jq must never see these, even in an unused branch.
  for (const source of ['..', '..exitCode', 'def f: f; f', 'inputs', '$ENV', 'env', 'debug', 'halt', 'include "number";',
    'import "number" as x;', '"\\(input)"', '"arbitrary"', '.unknown', '.[]', '[.]', '{}', '.,.', '1e9999', '1234567890',
    '.) | . | (.', 'fromjson\0', 'fromjson #', 'if true then . else recurse end', 'if true then . else $samples end',
    '"\\($samples)"', '('.repeat(32) + '.' + ')'.repeat(32)]) {
    assert(!allowedFilter(source), source);
  }
  assert(allowedFilter('('.repeat(31) + 'fromjson?' + ')'.repeat(31))); // exactly 64 tokens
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
      if (call.name === 'Agent') {
        const { subagent_type, ...withoutProfile } = call.arguments;
        assert.equal(matches({ ...call, arguments: withoutProfile }), !!call.arguments.resume);
      }
      if (id === 'join') assert(change({ wait: true, agent_id: ['cli-docs', 'API-DOCS'] }) && !change({ wait: 'any' }));
      if (call.name === 'background_watch') {
        if (call.arguments.filter) checkFilter(row, surface(id).tools);
        else assert(!change({ filter: '.' }), id);
        assert(!change({ timeoutSeconds: call.arguments.timeoutSeconds + 1 }), id);
        if (call.arguments.tool) {
          assert(!change({ intervalSeconds: 1 }), id);
          assert(!change({ args: { ...call.arguments.args, unexpected: true } }), id);
        }
        if (call.arguments.tool === 'read') {
          const { path } = call.arguments.args;
          assert(change({ args: { path: './' + path, offset: 1 } }) && !change({ args: { path, offset: 2 } }), id);
          assert(change({ args: { path, offset: null, limit: 1 } }), id);
          assert(!change({ args: { path, offset: null, limit: 0 } }), id);
        }
      }
      if (id === 'terra') assert(!change({ model: 'example/astra' }));
    }
    for (const row of pairs) await checkPair(row);
    console.log(split + ': checked ' + tools.length + ' choices and ' + pairs.length + ' continuation pairs offline');
  }
}
