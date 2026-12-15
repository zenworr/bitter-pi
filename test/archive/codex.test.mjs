import { test } from 'node:test';
import assert from 'node:assert/strict';
import { session, rows } from '../../src/archive/codex.mjs';

const timestamp = '2026-03-08T10:00:00.000Z';
const header = (payload) => ({ type: 'session_meta', timestamp, payload });
const record = (payload) => ({ type: 'response_item', timestamp, payload });
const message = (role, content, id) => record({ type: 'message', role, content, id });

test('Codex identifies rollouts, keeping forks and ambiguous sources', () => {
  const id = (payload) => session(header(payload), '/tmp/rollout.jsonl');
  assert.equal(id({ id: 'real', session_id: 'thread', parent_thread_id: 'parent' }), 'real');
  assert.equal(id({ source: { subagent: null }, session_id: 's' }), 's');
  assert.equal(id({}), 'rollout');
  for (const meta of [
    { thread_source: 'subagent' },
    { source: 'subagent' },
    { source: { subagent: { thread_spawn: {} } } },
  ])
    assert.equal(id(meta), null);
});

test('Codex preserves wrappers and repeated response items, not event mirrors or internals', () => {
  const prompt =
    '# AGENTS.md instructions for /tmp\n\n<INSTRUCTIONS>notes</INSTRUCTIONS>\n' +
    '<environment_context>context</environment_context>\n  Hi  ';
  const user = message(
    'user',
    [
      { type: 'input_text', text: prompt },
      { type: 'input_image', image_url: 'hidden' },
    ],
    'u',
  );
  const data = [
    header({ id: 'test' }),
    user,
    user,
    { type: 'event_msg', payload: { type: 'user_message', message: 'Hi' } },
    { type: 'compacted', payload: { message: 'hidden' } },
    message('system', 'hidden'),
    message('developer', 'hidden'),
    message('user', '<skill>example</skill>'),
    message('user', '<turn_aborted>example</turn_aborted>'),
    record({ type: 'reasoning', text: 'hidden' }),
    record({
      type: 'message',
      role: 'assistant',
      parent_id: 'u',
      content: [{ type: 'output_text', text: 'A <skill>quote</skill>' }],
    }),
    message('user', 'again'),
    message('user', 'again'),
    { ...message('user', 'again'), timestamp: '2025-01-01' },
  ];
  const result = [...rows(data)];
  assert.deepEqual(
    result.map((r) => r.text),
    [
      prompt,
      prompt,
      '<skill>example</skill>',
      '<turn_aborted>example</turn_aborted>',
      'A <skill>quote</skill>',
      'again',
      'again',
      'again',
    ],
  );
  assert.equal(result[4].parentId, 'u');
  assert.equal(result[4].id, 'line:11');
  assert.deepEqual([...rows(data, true)], result);
});

test('Codex exposes ordered calls and public outputs only on request', () => {
  const data = [
    message(
      'assistant',
      [
        { type: 'text', text: 'A' },
        { type: 'tool_use', name: 'nested', id: 'c', input: { n: 1 } },
        { type: 'text', text: 'B' },
      ],
      'a',
    ),
    record({ type: 'function_call', name: 'read', arguments: '{"x":1}', call_id: 'r' }),
    record({
      type: 'function_call_output',
      call_id: 'r',
      output: [
        { type: 'input_text', text: 'ok' },
        { type: 'input_image', text: 'hidden' },
      ],
    }),
    record({ type: 'custom_tool_call', call_id: 'p', name: 'patch', input: '123' }),
    record({ type: 'custom_tool_call_output', call_id: 'p', output: 'bad', status: 'failed' }),
    record({ type: 'local_shell_call', action: { command: ['pwd'] } }),
    record({ type: 'web_search_call', action: { query: 'hello' } }),
    record({ type: 'function_call', arguments: '{' }),
  ];
  data.push(data[1], data[2], record({ type: 'function_call_output', call_id: 'r', output: 'more' }));
  const result = [...rows(data, true)];
  assert.deepEqual(
    [...rows(data)].map((r) => r.text),
    ['A', 'B'],
  );
  assert.deepEqual(
    result.map((r) => r.role),
    [
      'assistant',
      'toolCall',
      'assistant',
      'toolCall',
      'toolResult',
      'toolCall',
      'toolResult',
      'toolCall',
      'toolCall',
      'toolCall',
      'toolCall',
      'toolResult',
      'toolResult',
    ],
  );
  assert.deepEqual(result[1].arguments, { n: 1 });
  assert.deepEqual(result[3].arguments, { x: 1 });
  assert.deepEqual(result[4], {
    id: 'line:3',
    timestamp,
    role: 'toolResult',
    tool: 'read',
    callId: 'r',
    error: false,
    text: 'ok',
  });
  assert.equal(result[5].arguments, '123');
  assert.equal(result[6].error, true);
  assert.deepEqual(result[7].arguments.command, ['pwd']);
  assert.equal(result[8].arguments.query, 'hello');
  assert.equal(result[9].arguments, '{');
  assert.deepEqual(result[10].arguments, result[3].arguments);
  assert.equal(result[11].text, 'ok');
  assert.equal(result[12].text, 'more');
});
