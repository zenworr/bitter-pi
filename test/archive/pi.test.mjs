import assert from 'node:assert/strict';
import test from 'node:test';
import { rows, session } from '../../src/archive/pi.mjs';

const header = { type: 'session', id: 'primary', timestamp: '2026-03-10T12:00:00Z' };
const message = (id, role, content, parentId = null, fields = {}) => ({
  type: 'message',
  id,
  parentId,
  timestamp: header.timestamp,
  message: { role, content, ...fields },
});
const text = (text) => ({ type: 'text', text });
const prompt = message('u', 'user', 'prompt');

test('Pi distinguishes children from ordinary forks and primary sessions with agent-like titles', () => {
  assert.equal(session(header, '/project/main.jsonl'), 'primary');
  assert.equal(session(header, '/project/run-42/session.jsonl'), null);
  assert.equal(session(prompt), null);
  const fork = { ...header, parentSession: 'original' };
  for (const name of ['worker#01abcdef', 'subagent-review-5']) {
    const info = { type: 'session_info', name };
    assert.deepEqual([...rows([fork, prompt, info], true)], []);
    assert.equal([...rows([header, prompt, info])].length, 1);
    assert.equal([...rows([fork, prompt, info, { ...info, name: 'ordinary' }])].length, 1);
  }
  assert.equal([...rows([fork, prompt])].length, 1);
});

test('Pi never borrows a missing timestamp from the session or an earlier message', () => {
  const later = { ...prompt, id: 'later', timestamp: undefined };
  for (const prefix of [[header], [prompt], []])
    assert.equal([...rows([...prefix, later])].at(-1).timestamp, null);
});

test('Pi exports prose in storage order across branches with raw parent links and stable block IDs', () => {
  const args = { any: [1, { text: 'verbatim' }] };
  const records = [
    header,
    prompt,
    message(
      'a',
      'assistant',
      [
        { type: 'thinking', text: 'hidden' },
        text('before'),
        {
          type: 'toolCall',
          id: 'call',
          name: 'demo',
          namespace: 'tools',
          arguments: args,
          argumentsError: 'malformed',
          signature: 'hidden',
        },
        text('after'),
      ],
      'u',
    ),
    message('r', 'toolResult', [text('output'), { type: 'image', data: 'hidden' }, text('more')], 'a', {
      toolName: 'demo',
      toolCallId: 'call',
      isError: true,
      details: { trace: 'hidden' },
    }),
    message('fork', 'assistant', '  alternate  ', 'u'),
  ];
  const prose = [...rows(records)];
  assert.deepEqual(
    prose.map((r) => [r.id, r.parentId, r.text]),
    [
      ['u', null, 'prompt'],
      ['a:2', 'u', 'before'],
      ['a:4', 'u', 'after'],
      ['fork', 'u', '  alternate  '],
    ],
  );
  const full = [...rows(records, true)];
  assert.deepEqual(full, [
    prose[0],
    prose[1],
    {
      id: 'a:3',
      parentId: 'u',
      visibleParentId: 'a:2',
      timestamp: header.timestamp,
      role: 'toolCall',
      tool: 'demo',
      namespace: 'tools',
      callId: 'call',
      arguments: args,
      argumentsError: 'malformed',
    },
    { ...prose[2], visibleParentId: 'a:3' },
    {
      id: 'r',
      parentId: 'a',
      visibleParentId: 'a:4',
      timestamp: header.timestamp,
      role: 'toolResult',
      tool: 'demo',
      callId: 'call',
      error: true,
      text: 'output\nmore',
    },
    prose[3],
  ]);
});

test('Pi keeps leading wrappers, quoted examples and original source positions', () => {
  const context =
    '# AGENTS.md instructions for /project\n<INSTRUCTIONS>notes</INSTRUCTIONS>\n' +
    '<environment_context>metadata</environment_context>\n<memory-context>example</memory-context>\n';
  const records = [
    header,
    null,
    message(undefined, 'user', context + 'question'),
    message('u', 'user', 'Example: ' + context),
  ];
  assert.deepEqual(
    [...rows(records)].map((r) => [r.id, r.text]),
    [
      ['line:3', context + 'question'],
      ['u', 'Example: ' + context],
    ],
  );
});

test('Pi omits context-edited targets, internals and hidden commands in both views', () => {
  const records = [
    header,
    prompt,
    message('a', 'assistant', [text('forgotten'), { type: 'toolCall' }]),
    { type: 'compaction', summary: 'derived' },
    { type: 'custom', data: 'internal' },
    { type: 'custom_message', display: false, content: 'silent' },
    message('s', 'system', 'internal'),
    message('b', 'bashExecution', [], null, { excludeFromContext: true, command: 'hidden' }),
    { type: 'context_edit', targetId: 'a' },
    { type: 'context_edit', targetId: 'u' },
  ];
  assert.deepEqual([...rows(records)], []);
  assert.deepEqual([...rows(records, true)], []);
  const visible = [
    { type: 'custom_message', id: 'notice', display: true, content: 'notice' },
    message('action', 'bashExecution', [], null, { command: 'pwd', output: '/example', exitCode: 0 }),
  ];
  assert.deepEqual([...rows(visible)], []);
  assert.deepEqual(
    [...rows(visible, true)].map((r) => [r.role, r.text]),
    [
      ['custom', 'notice'],
      ['bashExecution', '/example'],
    ],
  );
});

test('Pi keeps inline and standalone file and skill text verbatim, but not image blocks', () => {
  const file = '<file name="/project/file">\nbody\n</file>\nmore body\n</file>\n';
  const skill =
    '<skill name="demo" location="/demo">\nReferences are relative to /demo.\n\nbody\n</skill>\n\n';
  const quoted = '~~~\n' + file + '~~~';
  const inline = 'stdin ' + file + 'between\r\n' + file + 'question';
  const records = [
    header,
    message('u', 'user', [text(inline), { type: 'image', data: 'hidden' }]),
    message('v', 'user', skill + 'task'),
    message('w', 'user', skill),
    message('x', 'user', quoted),
    message('y', 'user', '<file name="relative">example</file>'),
    message('z', 'user', file),
  ];
  for (const full of [false, true])
    assert.deepEqual(
      [...rows(records, full)].map((r) => r.text),
      [inline, skill + 'task', skill, quoted, '<file name="relative">example</file>', file],
    );
});
