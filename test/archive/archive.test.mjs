import assert from 'node:assert/strict';
import fs, {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { once } from 'node:events';
import { syncBuiltinESMExports } from 'node:module';
import { crc32 } from 'node:zlib';
import { Worker } from 'node:worker_threads';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { locations, materialize, refresh } from '../../src/archive/archive.mjs';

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

test('only a single Pi session includes compaction boundaries, without checkpoint contents', (t) => {
  const { file, view } = fixture(t);
  const base = { type: 'compaction', timestamp: header.timestamp, tokensBefore: 100, summary: 'private' };
  appendFileSync(file, lines(
    { ...base, id: 'a', parentId: 'u', systemMessage: { content: 'private prompt' } },
    { ...base, id: 'b', parentId: 'a', details: { native: 'route', window: { block: { signature: 'private' } } } },
    { ...base, id: 'invalid', tokensBefore: { text: 'private' } },
  ));
  const { rows } = view();
  assert.deepEqual(rows.map(r => r.text), ['first']);
  const { session, source } = rows[0];
  const cut = { session, source, timestamp: header.timestamp, role: 'compaction', tokensBefore: 100 };
  assert.deepEqual(view(session).rows, [
    rows[0],
    { ...cut, id: 'a', parentId: 'u', method: 'text' },
    { ...cut, id: 'b', parentId: 'a', method: 'native' },
  ]);
});

test('peer count includes an unterminated last row but not an empty file', (t) => {
  const { roots, view } = fixture(t);
  const peer = join(roots.cache, 'peer.jsonl');
  const remote = { session: 'remote:pi:one', source: 'pi', role: 'user', text: 'peer' };
  writeFileSync(peer, '');
  assert.deepEqual(view().texts, ['first']);
  writeFileSync(peer, lines(remote) + JSON.stringify({ ...remote, text: 'last' }));
  const all = view();
  assert.deepEqual(all.texts, ['first', 'peer', 'last']);
  assert.deepEqual(view().stamp, all.stamp);

  // A stale combined index must not force a local rebuild.
  const path = join(roots.cache, 'global.jsonl.meta');
  const meta = JSON.parse(readFileSync(path, 'utf8'));
  writeFileSync(path, JSON.stringify({ ...meta, version: -1, count: 2 }));
  assert.deepEqual(view().texts, all.texts);
  assert.equal(JSON.parse(readFileSync(path, 'utf8')).local, meta.local);
});

test('Claude agent records after a preamble stay out of prose and tool details', (t) => {
  const { roots, view } = fixture(t);
  const sessionId = 'mixed';
  const content = [
    { type: 'text', text: 'private' },
    { type: 'tool_use', id: 'call', name: 'demo', input: { text: 'private' } },
  ];
  writeFileSync(
    join(roots.claude, 'mixed.jsonl'),
    lines(
      { type: 'queue-operation', sessionId },
      { type: 'user', sessionId, message: { role: 'user', content: 'main' } },
      { type: 'assistant', sessionId, agentId: 'child', message: { role: 'assistant', content } },
    ),
  );
  assert.deepEqual(view().texts.sort(), ['first', 'main']);
  assert.deepEqual(view('local:claude:mixed').texts, ['main']);
});

test('stale indexes invalidate unchanged sources; peer replacement never enters the local export', (t) => {
  const { roots, file, view } = fixture(t);
  const local = join(roots.cache, 'local.jsonl');
  const peer = join(roots.cache, 'peer.jsonl');
  const remote = { session: 'remote:pi:one', source: 'pi', role: 'user', text: 'old' };
  writeFileSync(peer, lines(remote));
  const prompt = '<file name="/project/note">\noriginal\n</file>\nquestion';
  const user = message('u', prompt);
  user.message.details = { internal: 'hidden' };
  const system = message('s', 'hidden');
  system.message.role = 'system';
  writeFileSync(file, lines(header, user, system));
  const before = view();
  const inode = statSync(local).ino;
  // Invalidate the version but leave valid stamps and byte ranges.
  for (const name of ['local', 'global']) {
    const path = join(roots.cache, name + '.jsonl.meta');
    const meta = JSON.parse(readFileSync(path, 'utf8'));
    writeFileSync(path, JSON.stringify({ ...meta, version: -1 }));
  }
  const after = view();
  assert.notEqual(statSync(local).ino, inode);
  assert.notDeepEqual(after.stamp, before.stamp);
  assert.deepEqual(after.texts, [prompt, 'old']);
  writeFileSync(peer, lines({ ...remote, text: 'fresh peer' }));
  assert.deepEqual(view().texts, [prompt, 'fresh peer']);
  appendFileSync(file, lines(message('again', prompt)));
  const exported = refresh(roots, mkdtempSync(join(roots.cache, 'refresh-')));
  assert.equal(exported.count, 2);
  const data = readFileSync(local, 'utf8');
  assert.doesNotMatch(data, /hidden|remote/);
  const rows = data.trimEnd().split('\n').map(JSON.parse);
  assert.deepEqual(rows.map((r) => r.text), [prompt, prompt]);
  assert.deepEqual(view().texts, [prompt, prompt, 'fresh peer']);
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
  appendFileSync(file, lines(message('u', 'still redacted')));
  assert.deepEqual(view().texts, ['second', 'third']);
  appendFileSync(file, lines({ id: 'rename', type: 'session_info', name: 'Blocked' }));
  assert.deepEqual(view().texts, []);
});

test('edited sessions reuse the prefix without resurrecting a redacted ID', (t) => {
  const { file, view } = fixture(t);
  appendFileSync(file, lines(
    { type: 'message', id: 'tool', message: { role: 'toolResult', content: 'old payload' } },
    { type: 'context_edit', id: 'edit', targetId: 'π' },
  ));
  assert.deepEqual(view().texts, ['first']);
  const parse = t.mock.method(JSON, 'parse');
  for (const id of ['b', 'c']) {
    appendFileSync(file, lines(message(id, id), message('π', 'still redacted')));
    assert.equal(view().texts.at(-1), id);
  }
  assert.equal(parse.mock.calls.some((c) => String(c.arguments[0]).includes('old payload')), false);
});

test('a renamed fork is classified by its last title in both views', (t) => {
  const { file, view } = fixture(t);
  const info = { type: 'session_info', name: 'worker#01abcdef' };
  writeFileSync(file, lines({ ...header, parentSession: 'original' }, info, message('u', 'kept')));
  assert.deepEqual(view().texts, []);
  appendFileSync(file, lines({ ...info, name: 'ordinary' }));
  assert.deepEqual(view().texts, ['kept']);
  assert.deepEqual(view('local:pi:one').texts, ['kept']);
});

test('fork prefilter recognizes escaped title records even without a literal suffix', (t) => {
  const { file, view } = fixture(t);
  const fork = { ...header, parentSession: 'original' };
  const agent = { type: 'session_info', name: 'subagent-old' };
  writeFileSync(file, lines(fork, agent, message('u', 'kept')));
  assert.deepEqual(view().texts, []);
  for (const type of [String.raw`session\u005Finfo`, String.raw`session_inf\u006f`]) {
    appendFileSync(file, '{"type":"custom","type":"' + type + '","name":"ordinary"}\n');
    assert.deepEqual(view().texts, ['kept']);
    appendFileSync(file, lines(agent));
    assert.deepEqual(view().texts, []);
  }
});

test('escaped fork renames, UTF-8 edits and block positions survive both views', (t) => {
  const { file, roots, view } = fixture(t);
  const text = '🪶\n字\r\n"quoted"\\\u0000';
  const call = { type: 'toolCall', id: '调用', arguments: { text } };
  const mixed = {
    type: 'message',
    parentId: 'π',
    message: { role: 'assistant', content: [{ type: 'thinking' }, call, { type: 'text', text }] },
  };
  const rename = String.raw`{"type":"session_\u0069nfo","name":"公開"}`;
  const records = lines(
    { ...header, parentSession: 'original' },
    { type: 'session_info', name: 'subagent-old' },
    message('π', 'gone'),
    mixed,
    { type: 'context_edit', targetId: 'π' },
  );
  writeFileSync(file, records + rename + '\n');
  const session = 'local:pi:one';
  assert.deepEqual(view().rows.map((r) => [r.id, r.parentId, r.text]), [['line:4:3', 'π', text]]);
  const full = view(session).rows;
  assert.deepEqual(full.map((r) => r.id), ['line:4:2', 'line:4:3']);
  assert.deepEqual(full[0].arguments, { text });
  assert.equal(full[0].callId, call.id);
  writeFileSync(roots.exclude, JSON.stringify({ labels: ['公開'] }));
  assert.deepEqual(view().rows, []);
  assert.throws(() => view(session), /not found/i);
});

test('Pi consumes complete JSON even for discarded tool results and repeated keys', (t) => {
  const { file, view } = fixture(t);
  const start = '{"type":"message","message":{"role":"toolResult","content":"' + '中'.repeat(4096);
  writeFileSync(file, lines(header) + start + '","role":"user","content":"kept"}}\n');
  assert.deepEqual(view().texts, ['kept']);
  writeFileSync(file, lines(header) + start + '","details":bad}}\n');
  assert.throws(() => view(), /session/i);
  assert.throws(() => view('local:pi:one'), SyntaxError);
});

// Change the input immediately after its first read; no polling or timing assumptions.
function duringRead(file, mutate, read) {
  const { readSync } = fs;
  const inode = statSync(file).ino;
  let changed = false;
  fs.readSync = (fd, ...args) => {
    const n = readSync(fd, ...args);
    if (!changed && fs.fstatSync(fd).ino === inode) {
      changed = true;
      mutate();
    }
    return n;
  };
  syncBuiltinESMExports();
  try {
    return read();
  } finally {
    fs.readSync = readSync;
    syncBuiltinESMExports();
    assert.ok(changed);
  }
}

test('fork, incremental and full reads pin one prefix across concurrent appends', (t) => {
  const { file, roots, view } = fixture(t);
  writeFileSync(file, lines({ ...header, parentSession: 'fork' }, message('u', 'first')));
  function append(record, session) {
    const before = readFileSync(file);
    const result = duringRead(file, () => appendFileSync(file, lines(record)), () => view(session));
    if (!session) {
      const [input] = JSON.parse(readFileSync(join(roots.cache, 'local.jsonl.meta'), 'utf8')).inputs;
      assert.equal(Number(input.version.split(':')[2]), before.length);
      assert.equal(input.crc, crc32(before));
    }
    return result.texts;
  }
  assert.deepEqual(append(message('v', '第二')), ['first']);
  assert.deepEqual(append(message('w', 'third')), ['first', '第二']);
  // A rename in the indexed tail forces a full projection. The concurrent
  // append still belongs to the next view, not this snapshot's CRC.
  appendFileSync(file, lines({ type: 'session_info', name: 'renamed', id: 'name' }));
  assert.deepEqual(append({ type: 'session_info', name: 'later' }), ['first', '第二', 'third']);
  const edit = { type: 'context_edit', targetId: 'u' };
  assert.deepEqual(append(edit, 'local:pi:one'), ['first', '第二', 'third']);
  assert.deepEqual(view('local:pi:one').texts, ['第二', 'third']);
  assert.deepEqual(view().texts, ['第二', 'third']);
});

test('replacement or rewrite plus growth cannot publish a stale projection', (t) => {
  const { file, view } = fixture(t);
  const replacement = lines(header, message('u', 'secret'), { type: 'context_edit', targetId: 'u' });
  const overwrite = () => writeFileSync(file, replacement);
  assert.throws(() => duringRead(file, overwrite, () => view('local:pi:one')), /rewritten/);
  assert.deepEqual(view().texts, []);
  writeFileSync(file, lines(header, message('u', 'secret')));
  view();
  appendFileSync(file, lines(message('v', 'second')));
  const replace = () => {
    writeFileSync(file + '.new', replacement);
    fs.renameSync(file + '.new', file);
  };
  assert.throws(() => duringRead(file, replace, view), /session/i);
  assert.deepEqual(view().texts, []);
});

test('an active session resolves directly after an append and still verifies its identity', (t) => {
  const { file, view, roots } = fixture(t);
  view();
  appendFileSync(file, lines(message('v', 'second')));
  const other = join(roots.pi, 'a.jsonl');
  writeFileSync(other, 'invalid unrelated record\n');
  assert.deepEqual(view('local:pi:one').texts, ['first', 'second']);
  writeFileSync(roots.exclude, JSON.stringify({ sessions: ['pi:one'] }));
  assert.throws(() => view('local:pi:one'), /not found/i);
  rmSync(roots.exclude);
  writeFileSync(file, lines({ ...header, id: 'moved' }, message('u', 'wrong')));
  writeFileSync(other, lines(header, message('u', 'right')));
  assert.deepEqual(view('local:pi:one').texts, ['right']);
});

test('concurrent cold readers share one pinned snapshot across a later refresh', async (t) => {
  const { roots, file, view } = fixture(t);
  const peer = join(roots.cache, 'peer.jsonl');
  writeFileSync(peer, lines({ session: 'remote:pi:one', role: 'user', text: 'peer' }));
  appendFileSync(file, lines(message('big', 'x'.repeat(1024 * 1024))));
  const results = await Promise.all(
    Array.from({ length: 5 }, async () => {
      const work = mkdtempSync(join(roots.cache, 'read-'));
      const worker = new Worker(new URL('../../src/archive/worker.mjs', import.meta.url), {
        env: {
          PI_CODING_AGENT_DIR: join(roots.pi, '..'),
          CLAUDE_CONFIG_DIR: join(roots.claude, '..'),
          CODEX_HOME: join(roots.codex, '..'),
          XDG_DATA_HOME: join(roots.opencode, '../..'),
          XDG_CACHE_HOME: join(roots.cache, '..'),
          XDG_CONFIG_HOME: join(roots.exclude, '..'),
        },
        workerData: { work },
      });
      const [result] = await once(worker, 'message');
      return result;
    }),
  );
  assert.equal(new Set(results.map((r) => statSync(r.path).ino)).size, 1);
  appendFileSync(file, lines(message('later', 'later')));
  assert.equal(view().rows.length, 4);
  for (const { path, count } of results) {
    assert.equal(count, 3);
    assert.equal(readFileSync(path, 'utf8').trimEnd().split('\n').length, count);
  }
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

test('normalized whole labels exclude cached prose and direct expansion', (t) => {
  const { roots, file, view } = fixture(t);
  appendFileSync(file, lines({ type: 'session_info', name: '  Ｐrivate  ' }));
  writeFileSync(roots.exclude, JSON.stringify({ labels: ['priv'] }));
  assert.deepEqual(view().texts, ['first']);
  writeFileSync(roots.exclude, JSON.stringify({ labels: ['private'] }));
  assert.deepEqual(view().rows, []);
  assert.throws(() => view('local:pi:one'), /not found/i);
});
