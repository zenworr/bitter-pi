import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { sessions } from '../../src/archive/opencode.mjs';

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'gm-test-'));
  const path = join(dir, 'opencode.db');
  const db = new DatabaseSync(path);
  t.after(() => {
    db.close();
    rmSync(dir, { recursive: true });
  });
  db.exec(`PRAGMA journal_mode=WAL;
     CREATE TABLE session (id TEXT PRIMARY KEY, parent_id TEXT, title TEXT, directory TEXT, time_created INTEGER);
     CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, data TEXT, time_created INTEGER);
     CREATE TABLE part (id TEXT PRIMARY KEY, message_id TEXT, data TEXT, time_created INTEGER);
     INSERT INTO session VALUES ('s', NULL, 'test', '/tmp', 0), ('fork', 's', 'fork', NULL, 1),
       ('orphan', NULL, 'a (@general subagent)', NULL, 2), ('child', 's', 'a (@general subagent)', NULL, 3);`);
  const insert = (table) => {
    const stmt = db.prepare('INSERT INTO ' + table + ' VALUES (?, ?, ?, ?)');
    return (id, parent, data, time = 1760000000000) => stmt.run(id, parent, JSON.stringify(data), time);
  };
  return { path, db, message: insert('message'), part: insert('part') };
}
const collect = (path, target) => Array.from(sessions(path, target), (s) => ({ ...s, rows: [...s.rows] }));

test('OpenCode excludes only known agents; reads a single WAL snapshot', (t) => {
  const { path, message, part } = fixture(t);
  const it = sessions(path);
  const first = it.next().value;
  message('u', 's', { role: 'user' });
  part('p', 'u', { type: 'text', text: ' hello ' });
  assert.equal(first.cwd, '/tmp');
  assert.deepEqual([...first.rows], []);
  assert.deepEqual(
    [...it].map((s) => s.id),
    ['fork', 'orphan'],
  );
  assert.deepEqual(collect(path, 'child'), []);
  assert.deepEqual(collect(path, 'missing'), []);
  assert.equal(collect(path, 's')[0].rows[0].text, ' hello ');
});

test('OpenCode streams ordered prose; full view interleaves tool states without metadata', (t) => {
  const { path, message, part } = fixture(t);
  message('u', 's', { role: 'user', summary: { title: 'short' } }, 1);
  message('a', 's', { role: 'assistant', parentID: 'u' });
  message('b', 's', { role: 'assistant', summary: true });
  message('c', 's', { role: 'system' });
  part('u1', 'u', { type: 'text', text: 'user' });
  part('u2', 'u', { type: 'text', synthetic: true, text: 'hidden' });
  part('u3', 'u', { type: 'text', ignored: true, text: 'hidden' });
  part('u4', 'u', { type: 'file', url: 'hidden' });
  part('b1', 'b', { type: 'text', text: 'hidden' });
  part('c1', 'c', { type: 'text', text: 'hidden' });
  part('a3', 'a', { type: 'text', text: 'after' });
  part('a1', 'a', { type: 'text', text: 'before' });
  part('a2', 'a', {
    type: 'tool',
    callID: 'x',
    tool: 'test',
    state: { status: 'completed', input: { x: 4 }, output: 'out', metadata: { secret: 'hidden' } },
  });
  part('a4', 'a', { type: 'tool', state: { status: 'error', error: 'bad' } });
  part('a5', 'a', { type: 'tool', state: { status: 'running', raw: '{' } });
  part('a6', 'a', { type: 'reasoning', text: 'hidden' });
  const archive = collect(path)[0].rows;
  assert.deepEqual(
    archive.map((r) => r.text),
    ['user', 'before', 'after'],
  );
  const [s] = collect(path, 's');
  assert.deepEqual(
    s.rows.filter((r) => !r.role.startsWith('tool')),
    archive,
  );
  assert.deepEqual(
    s.rows.map((r) => r.role),
    ['user', 'assistant', 'toolCall', 'toolResult', 'assistant', 'toolCall', 'toolResult', 'toolCall'],
  );
  assert.deepEqual(s.rows[2].arguments, { x: 4 });
  assert.equal(s.rows[3].callId, 'x');
  assert.equal(s.rows[3].text, 'out');
  assert.equal(s.rows[3].parentId, 'u');
  assert.equal(s.rows[6].error, true);
  assert.equal(s.rows[6].text, 'bad');
  assert.equal(new Set(s.rows.map((r) => r.id)).size, s.rows.length);
  assert.doesNotMatch(JSON.stringify(s), /hidden/);
});

test('OpenCode marks only explicitly interrupted reply text in search and detail', (t) => {
  const { path, message, part } = fixture(t);
  const text = 'The deployment is safe';
  message('a', 's', { role: 'assistant', error: { name: 'MessageAbortedError', data: { message: 'private' } } });
  message('b', 's', { role: 'assistant', finish: 'stop' });
  message('c', 's', { role: 'assistant', error: { name: 'OtherError' } });
  for (const id of ['a', 'b', 'c']) part(id, id, { type: 'text', text });
  for (const target of [undefined, 's']) {
    const { rows } = collect(path, target)[0];
    assert.deepEqual(rows.map(r => [r.text, r.stopReason]), [[text, 'aborted'], [text, undefined], [text, undefined]]);
    assert.doesNotMatch(JSON.stringify(rows), /private/);
  }
});

test('OpenCode fails closed without the columns used for exclusions and child filtering', (t) => {
  const { path, db } = fixture(t);
  db.exec('ALTER TABLE session DROP COLUMN title');
  assert.throws(() => collect(path), /no such column: title/);
  assert.throws(() => collect(path, 'child'), /no such column: title/);
});

test('OpenCode surfaces malformed JSON', (t) => {
  const { path, db, message } = fixture(t);
  message('u', 's', { role: 'user' });
  db.exec("INSERT INTO part VALUES ('p', 'u', '{', 1)");
  assert.throws(() => collect(path), /malformed JSON/);
  assert.deepEqual(collect(path, 'fork')[0].rows, []);
});
