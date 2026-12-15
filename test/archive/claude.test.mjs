import assert from 'node:assert/strict';
import test from 'node:test';
import { rows, session } from '../../src/archive/claude.mjs';

const timestamp = '2026-03-10T12:01:02Z';
const message = (uuid, role, content, parentUuid = null) => ({
  type: role,
  uuid,
  parentUuid,
  timestamp,
  sessionId: 'main',
  message: { role, content },
});
const text = (text) => ({ type: 'text', text });
const prompt = message('u', 'user', 'question');

test('Claude uses native IDs, falls back to the filename and omits marked agent artifacts', () => {
  assert.equal(session(prompt, '/project/not-main.jsonl'), 'main');
  assert.equal(session({ type: 'file-history-snapshot' }, '/project/fallback.jsonl'), 'fallback');
  assert.equal(session({ ...prompt, isSidechain: true }, '/project/main.jsonl'), null);
  assert.equal(session({ ...prompt, agentId: 'child' }, '/project/agent-child.jsonl'), null);
  assert.equal(session(prompt, '/project/agent-child.jsonl'), 'main');
});

test('Claude preserves interleaving, original parent UUIDs and arbitrary tool inputs in full mode only', () => {
  const input = { flags: [false, null], nested: { count: 3 } };
  const records = [
    prompt,
    message(
      'a',
      'assistant',
      [
        text('before'),
        { type: 'thinking', text: 'hidden' },
        { type: 'tool_use', id: 'call', name: 'demo', input, signature: 'hidden' },
        text('after'),
      ],
      'u',
    ),
    message(
      'r',
      'user',
      [
        {
          type: 'tool_result',
          tool_use_id: 'call',
          is_error: true,
          content: [text('one'), { type: 'image', data: 'hidden' }, text('two')],
        },
        text('follow-up'),
      ],
      'a',
    ),
  ];
  const prose = [...rows(records)];
  assert.deepEqual(
    prose.map((r) => [r.id, r.parentId, r.role, r.text]),
    [
      ['u', null, 'user', 'question'],
      ['a:1', 'u', 'assistant', 'before'],
      ['a:4', 'u', 'assistant', 'after'],
      ['r:2', 'a', 'user', 'follow-up'],
    ],
  );
  assert.deepEqual(
    [...rows(records, true)],
    [
      prose[0],
      prose[1],
      {
        id: 'a:3',
        timestamp,
        parentId: 'u',
        role: 'toolCall',
        tool: 'demo',
        callId: 'call',
        arguments: input,
      },
      prose[2],
      {
        id: 'r:1',
        timestamp,
        parentId: 'a',
        role: 'toolResult',
        tool: 'demo',
        callId: 'call',
        error: true,
        text: 'one\ntwo',
      },
      prose[3],
    ],
  );
});

test('Claude filters by record fields, not wrapper-like user text', () => {
  const records = [
    prompt,
    ...['isMeta', 'isSidechain', 'isCompactSummary', 'isApiErrorMessage'].map((key) => ({
      ...prompt,
      [key]: true,
    })),
    ...['system', 'progress', 'summary', 'attachment', 'queue-operation', 'file-history-snapshot'].map(
      (type) => ({ ...prompt, type }),
    ),
    { type: 'assistant', message: { role: 'assistant', model: '<synthetic>', content: 'placeholder' } },
    message('s', 'assistant', [{ type: 'redacted_thinking', text: 'hidden' }]),
    message('t', 'user', '<system-reminder>notes\ninfo</system-reminder>original'),
    message('out', 'user', [text('<local-command-stdout>result</local-command-stdout>')]),
    message('v', 'user', '<task-notification>generated</task-notification>'),
    message('example', 'user', 'Example: <system-reminder>literal</system-reminder>'),
    message('q', 'assistant', '  original  '),
  ];
  for (const full of [false, true])
    assert.deepEqual(
      [...rows(records, full)].map((r) => r.text),
      [
        'question',
        '<system-reminder>notes\ninfo</system-reminder>original',
        '<local-command-stdout>result</local-command-stdout>',
        '<task-notification>generated</task-notification>',
        'Example: <system-reminder>literal</system-reminder>',
        '  original  ',
      ],
    );
});
