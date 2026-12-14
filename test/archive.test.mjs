import assert from 'node:assert/strict';
import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { locations, materialize } from '../src/archive.mjs';

const lines = (...records) => records.map((r) => JSON.stringify(r) + '\n').join('');
const header = { type: 'session', id: 'one', timestamp: '2026-02-01T12:00:00Z' };
const message = (id, content) => ({ type: 'message', id, message: { role: 'user', content } });

function fixture(t) {
  const home = mkdtempSync(join(tmpdir(), 'pi-archive-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const roots = {
    ...locations(home, {}),
    host: 'local',
    exclude: join(home, 'exclude.json'),
    fallback: join(home, 'fallback.jsonl'),
  };
  for (const dir of [roots.pi, roots.claude, roots.cache]) mkdirSync(dir, { recursive: true });
  const file = join(roots.pi, 'one.jsonl');
  writeFileSync(file, lines(header, message('u', 'first')));
  function view(session) {
    const { path, count } = materialize(roots, mkdtempSync(join(roots.cache, 'read-')), session);
    const rows = readFileSync(path, 'utf8').split('\n').filter(Boolean).map(JSON.parse);
    assert.equal(rows.length, count);
    const { ino, mtimeNs } = statSync(path, { bigint: true });
    return { rows, stamp: [ino, mtimeNs], texts: rows.map((r) => r.text) };
  }
  return { roots, file, view };
}

test('reuse unchanged output, finish a partial line, apply edits and drop deleted files', (t) => {
  const { file, view } = fixture(t);
  const first = view();
  assert.deepEqual(view().stamp, first.stamp);
  const next = lines(message('v', 'second'));
  appendFileSync(file, next.slice(0, -3));
  assert.deepEqual(view().texts, ['first']);
  appendFileSync(file, next.slice(-3));
  assert.deepEqual(view().texts, ['first', 'second']);
  appendFileSync(file, lines({ type: 'context_edit', targetId: 'u' }));
  assert.deepEqual(view().texts, ['second']);
  assert.deepEqual(view(first.rows[0].session).texts, ['second']);
  rmSync(file);
  assert.deepEqual(view().rows, []);
  assert.throws(() => view(first.rows[0].session), /not found/i);
});

test('combine sources and peer prose, expand only the named local session', (t) => {
  const { roots, file, view } = fixture(t);
  appendFileSync(
    file,
    lines({
      type: 'message',
      id: 'a',
      message: {
        role: 'assistant',
        content: [{ type: 'toolCall', id: 'call', name: 'demo', arguments: { path: 'example' } }],
      },
    }),
  );
  writeFileSync(
    join(roots.claude, 'two.jsonl'),
    lines({ sessionId: 'two', type: 'user', message: { role: 'user', content: 'other' } }),
  );
  const peer = join(roots.cache, 'peer.jsonl');
  const remote = { session: 'remote:pi:one', source: 'pi', role: 'user', text: 'peer' };
  writeFileSync(peer, lines(remote));
  const all = view();
  assert.deepEqual(all.rows.map((r) => r.session).sort(), [
    'local:claude:two',
    'local:pi:one',
    'remote:pi:one',
  ]);
  assert.deepEqual(view().stamp, all.stamp);
  const full = view('local:pi:one');
  assert.deepEqual(
    full.rows.map((r) => r.role),
    ['user', 'toolCall'],
  );
  assert.deepEqual(full.rows[1].arguments, { path: 'example' });
  assert.throws(() => view(remote.session), /host/i);
  writeFileSync(peer, lines({ ...remote, text: 'updated peer' }));
  assert.deepEqual(view().texts.sort(), ['first', 'other', 'updated peer']);
  rmSync(peer);
  appendFileSync(file, lines(message('v', 'second')));
  assert.deepEqual(view().texts.sort(), ['first', 'other', 'second']);
});

test('Pi refresh appends, but rewriting the prefix, editing or relabeling invalidates cached rows', (t) => {
  const { file, view, roots } = fixture(t);
  writeFileSync(roots.exclude, JSON.stringify({ labels: ['blocked'] }));
  view();
  appendFileSync(file, lines(message('b', 'second')));
  assert.deepEqual(view().texts, ['first', 'second']);
  writeFileSync(file, lines(header, message('u', 'other'), message('b', 'second'), message('c', 'third')));
  assert.deepEqual(view().texts, ['other', 'second', 'third']);
  appendFileSync(file, lines({ id: 'edit', type: 'context_edit', targetId: 'u' }));
  assert.deepEqual(view().texts, ['second', 'third']);
  appendFileSync(file, lines({ id: 'rename', type: 'session_info', name: 'Blocked' }));
  assert.deepEqual(view().texts, []);
});

test('a complete final record does not require a newline', (t) => {
  const { file, view } = fixture(t);
  appendFileSync(file, JSON.stringify(message('last', 'final')));
  assert.deepEqual(view().texts, ['first', 'final']);
});

test('malformed complete records fail without publishing partial output', (t) => {
  const { roots, file, view } = fixture(t);
  view();
  const cache = join(roots.cache, 'local.jsonl');
  const before = readFileSync(cache);
  appendFileSync(file, 'invalid record\n');
  assert.throws(() => view(), /session|record|JSON/i);
  assert.deepEqual(readFileSync(cache), before);
  writeFileSync(file, lines(header, message('v', 'repaired')));
  assert.deepEqual(view().texts, ['repaired']);
});

test('changing exclusions invalidates cached prose and blocks direct expansion', (t) => {
  const { roots, view } = fixture(t);
  const session = view().rows[0].session;
  writeFileSync(roots.exclude, JSON.stringify({ sessions: ['pi:one'], labels: [] }));
  assert.deepEqual(view().rows, []);
  assert.throws(() => view(session), /excluded|disabled|not found/i);
  rmSync(roots.exclude);
  assert.deepEqual(view().texts, ['first']);
});

test('exclude session labels and fallback IDs; excerpts cannot be expanded', (t) => {
  const { roots, file, view } = fixture(t);
  appendFileSync(file, lines({ type: 'session_info', name: 'Private' }));
  const old = { source: 'pi', session: 'local:pi:gone', role: 'user', text: 'excerpt', excerpt: true };
  writeFileSync(roots.fallback, lines(old, { ...old, excerpt: false }));
  assert.deepEqual(view().texts.sort(), ['excerpt', 'first']);
  assert.throws(() => view(old.session), /not found/i);
  assert.throws(() => view('local:fallback:gone'), /not found/i);
  writeFileSync(roots.exclude, JSON.stringify({ sessions: ['pi:gone'], labels: ['private'] }));
  assert.deepEqual(view().rows, []);
  assert.throws(() => view('local:pi:one'), /excluded|disabled|not found/i);
});
