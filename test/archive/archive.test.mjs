import assert from 'node:assert/strict';
import fs, {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { once } from 'node:events';
import { syncBuiltinESMExports } from 'node:module';
import { crc32 } from 'node:zlib';
import { Worker } from 'node:worker_threads';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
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
  function view(session, from = roots) {
    const { path, count } = materialize(from, mkdtempSync(join(roots.cache, 'read-')), session);
    const rows = readFileSync(path, 'utf8').split('\n').filter(Boolean).map(JSON.parse);
    assert.equal(rows.length, count);
    const { ino, mtimeNs } = statSync(path, { bigint: true });
    return { rows, stamp: [ino, mtimeNs], texts: rows.map((r) => r.text) };
  }
  return { home, roots, file, view };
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

test('Pi detail follows the approved branch across hidden metadata and late edits without another pass', (t) => {
  const { file, view } = fixture(t);
  const plan = (id) => ({ type: 'message', id, parentId: 'u', message: { role: 'assistant', content: [
    { type: 'text', text: 'Plan' }, { type: 'thinking' }, { type: 'text', text: id },
  ] } });
  let prose;
  for (const size of [0, 600000]) {
    for (const parentId of ['a', 'b']) {
      writeFileSync(file, lines(header, message('u', 'Choose'), plan('a'), plan('b'),
        { type: 'model_change', id: 'm', parentId, provider: 'demo', modelId: 'private' },
        { ...message('old', 'private' + 'x'.repeat(size)), parentId: 'm' },
        { ...message('yes', 'Approved'), parentId: 'old' },
        { type: 'context_edit', id: 'e', parentId: 'yes', targetId: 'old' }));
      const search = view().rows;
      prose ??= search;
      assert.deepEqual(search, prose);
      assert(search.every(r => !Object.hasOwn(r, 'visibleParentId')));
      const { rows } = checkReads(t, file, () => view('local:pi:one'), size ? 2 : 1);
      assert(!JSON.stringify(rows).includes('private'));
      assert.deepEqual(rows.map(({ visibleParentId, ...row }) => row), search);
      assert.equal(rows.at(-1).visibleParentId, parentId + ':3');
      assert.equal(rows.find(r => r.id === parentId + ':3').visibleParentId, parentId + ':1');
    }
  }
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

test('Claude message cwd overrides the session directory without changing the fallback', t => {
  const { roots, view } = fixture(t);
  writeFileSync(join(roots.claude, 'chat.jsonl'), lines(
    { type: 'queue-operation', cwd: '/initial' },
    { type: 'user', cwd: '/other', message: { role: 'user', content: 'changed' } },
    { type: 'assistant', message: { role: 'assistant', content: 'missing' } },
    { type: 'user', cwd: '', message: { role: 'user', content: 'empty' } },
  ));
  for (const session of [undefined, 'local:claude:chat']) {
    const rows = view(session).rows.filter(r => r.source === 'claude');
    assert.deepEqual(rows.map(r => r.cwd), ['/other', '/initial', '/initial']);
  }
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
  // Version 12 lost per-message Claude directories. Its stamps and byte ranges can still match.
  for (const name of ['local', 'global']) {
    const path = join(roots.cache, name + '.jsonl.meta');
    const meta = JSON.parse(readFileSync(path, 'utf8'));
    writeFileSync(path, JSON.stringify({ ...meta, version: 12 }));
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
    appendFileSync(file, 'broken\n' + lines(message(id, id), message('π', 'still redacted')));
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
  assert.deepEqual(full.map((r) => r.visibleParentId), [null, 'line:4:2']);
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
  writeFileSync(file, lines(header) + start + '","details":bad}}\n' + lines(message(undefined, 'after')));
  for (const session of [undefined, 'local:pi:one']) {
    assert.deepEqual(view(session).rows.map((r) => [r.id, r.text]), [['line:3', 'after']]);
  }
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
  assert.throws(() => duringRead(file, replace, view), /file was rewritten while Archive was reading it/);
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

test('profiles that link to the same sessions share the cache in both directions', (t) => {
  const { roots, file, view } = fixture(t);
  const profile = { ...roots };
  for (const source of ['pi', 'claude', 'codex']) {
    mkdirSync(roots[source], { recursive: true });
    profile[source] = join(roots.cache, source);
    symlinkSync(roots[source], profile[source]);
  }
  writeFileSync(join(roots.claude, 'chat.jsonl'), lines({ type: 'user', message: { role: 'user', content: 'claude' } }));
  writeFileSync(join(roots.codex, 'log.jsonl'), lines({ type: 'session_meta', payload: { id: 'log' } },
    { type: 'response_item', payload: { type: 'message', role: 'user', content: 'codex' } }));
  const first = view();
  assert.deepEqual(first.texts, ['first', 'claude', 'codex']);
  const linked = view(undefined, profile);
  assert.deepEqual([linked.rows, linked.stamp], [first.rows, first.stamp]);
  appendFileSync(file, lines(message('v', 'second')));
  const next = view(undefined, profile);
  assert.deepEqual(next.texts, ['first', 'second', 'claude', 'codex']);
  assert.deepEqual(view().stamp, next.stamp);
  assert.deepEqual(view('local:pi:one', profile).texts, ['first', 'second']);
  writeFileSync(roots.exclude, JSON.stringify({ sessions: ['pi:one'] }));
  assert.deepEqual(view(undefined, profile).texts, ['claude', 'codex']);
  assert.throws(() => view('local:pi:one', profile), /not found/i);
});

test('a retargeted, dangling or separate root never serves another profile’s sessions', (t) => {
  const { roots, view } = fixture(t);
  const other = join(roots.cache, 'other'), link = join(roots.cache, 'link');
  mkdirSync(other);
  writeFileSync(join(other, 'two.jsonl'), lines({ ...header, id: 'two' }, message('u', 'other')));
  // A link below a root was never followed. Resolving the root must not change that.
  symlinkSync(roots.pi, join(other, 'nested'));
  symlinkSync(join(roots.pi, 'one.jsonl'), join(other, 'one.jsonl'));
  const profile = { ...roots, pi: link };
  symlinkSync(roots.pi, link);
  assert.deepEqual(view(undefined, profile).texts, ['first']);
  unlinkSync(link);
  symlinkSync(other, link);
  // The cache still lists the first target, but the link no longer grants it.
  assert.throws(() => view('local:pi:one', profile), /not found/i);
  assert.deepEqual(view('local:pi:two', profile).texts, ['other']);
  assert.deepEqual(view(undefined, profile).texts, ['other']);
  assert.throws(() => view('local:pi:two'), /not found/i);
  assert.deepEqual(view().texts, ['first']);
  rmSync(other, { recursive: true });
  assert.deepEqual(view(undefined, profile).rows, []);
  assert.throws(() => view('local:pi:two', profile), /not found/i);
  unlinkSync(link);
  symlinkSync(link, link);
  assert.throws(() => view(undefined, profile), { code: 'ELOOP' });
  assert.throws(() => view('local:pi:one', profile), { code: 'ELOOP' });
});

test('detail lookup skips a link swapped in below a cached profile root, just like a scan', (t) => {
  const { roots, file, view } = fixture(t);
  const profile = { ...roots, pi: join(roots.cache, 'profile') };
  symlinkSync(roots.pi, profile.pi);
  assert.deepEqual(view().texts, ['first']);
  const elsewhere = join(roots.cache, 'elsewhere.jsonl');
  writeFileSync(elsewhere, lines(header, message('u', 'outside')));
  unlinkSync(file);
  symlinkSync(elsewhere, file);
  assert.throws(() => view('local:pi:one', profile), /not found/i);
  assert.deepEqual(view(undefined, profile).rows, []);
});

test('the outer profile cannot expand sessions indexed under an excluded directory', (t) => {
  const { roots, view } = fixture(t);
  for (const name of ['tasks', 'subagents', 'ordinary']) {
    const dir = join(roots.pi, 'project', name);
    mkdirSync(dir, { recursive: true });
    const profile = { ...roots, pi: join(roots.cache, name) };
    symlinkSync(dir, profile.pi);
    writeFileSync(join(dir, 'child.jsonl'), lines({ ...header, id: name }, message('u', name)));
    assert.deepEqual(view(undefined, profile).texts, [name]);
    assert.deepEqual(view(`local:pi:${name}`, profile).texts, [name]);
    if (name === 'ordinary') assert.deepEqual(view(`local:pi:${name}`).texts, [name]);
    else assert.throws(() => view(`local:pi:${name}`), /not found/i);
  }
  assert.deepEqual(view().texts.sort(), ['first', 'ordinary']);
});

test('a cached session replaced by a directory is no longer a detail candidate', (t) => {
  const { file, view } = fixture(t);
  view();
  unlinkSync(file);
  mkdirSync(file);
  assert.throws(() => view('local:pi:one'), /not found/i);
  assert.deepEqual(view().rows, []);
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
        workerData: { work, roots },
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

test('a damaged Pi append keeps the cached prefix and later rows through refresh and rebuild', (t) => {
  const { roots, file, view } = fixture(t);
  writeFileSync(join(roots.pi, 'two.jsonl'), lines({ ...header, id: 'two' }, message('t', 'other')));
  view();
  appendFileSync(file, '{"type":"message",\n' + lines(message('v', 'second')));
  const updated = view();
  assert.deepEqual(updated.texts.sort(), ['first', 'other', 'second']);
  assert.deepEqual(view().stamp, updated.stamp);
  appendFileSync(file, lines({ type: 'context_edit', id: 'cut', targetId: 'u' }));
  assert.deepEqual(view().texts.sort(), ['other', 'second']);
  assert.deepEqual(view('local:pi:one').texts, ['second']);
});

test('Pi uses the first parseable record as the header and skips files without one', (t) => {
  const { roots, file, view } = fixture(t);
  writeFileSync(join(roots.pi, 'broken.jsonl'), 'broken\n' + lines(message('u', 'orphan')));
  writeFileSync(file, 'broken\n' + lines(header, message(undefined, 'first')));
  for (const session of [undefined, 'local:pi:one']) {
    assert.deepEqual(view(session).rows.map((r) => [r.id, r.text]), [['line:3', 'first']]);
  }
});

for (const source of ['claude', 'codex']) {
  const meta = (id) => source === 'claude' ? { sessionId: id } : { type: 'session_meta', payload: { id } };
  const user = (content) => source === 'claude' ? { type: 'user', message: { role: 'user', content } }
    : { type: 'response_item', payload: { type: 'message', role: 'user', content } };
  const session = `local:${source}:open`;

  test(`malformed complete ${source} records fail without quoting or publishing partial output`, (t) => {
    const { roots, view } = fixture(t);
    mkdirSync(roots[source], { recursive: true });
    const bad = join(roots[source], 'a.jsonl');
    const good = join(roots[source], 'z.jsonl');
    writeFileSync(good, lines(meta('open'), user('good')));
    writeFileSync(bad, 'ARCHIVE_SENTINEL record\n');
    assert.deepEqual(view(session).texts, ['good']);
    assert.throws(() => view(`local:${source}:bad`), /Invalid session record/);
    unlinkSync(bad);
    assert.deepEqual(view().texts, ['first', 'good']);
    const cache = join(roots.cache, 'local.jsonl');
    const before = readFileSync(cache);
    writeFileSync(bad, 'ARCHIVE_SENTINEL record\n');
    assert.deepEqual(view(session).texts, ['good']);
    writeFileSync(bad, lines(meta('bad'), user('partial')) + 'ARCHIVE_SENTINEL record\n');
    assert.deepEqual(view(session).texts, ['good']);
    for (const id of [undefined, `local:${source}:bad`]) {
      assert.throws(() => view(id), (e) => {
        if (id) assert.ok(e instanceof SyntaxError);
        assert.match(String(e), /SyntaxError.*Invalid session record/);
        assert.doesNotMatch(e.message, /ARCHIVE_SENTINEL/);
        return true;
      });
    }
    assert.deepEqual(readFileSync(cache), before);
  });

  for (const id of [undefined, session]) {
    test(`${source} ${id ? 'detail' : 'index'} pins appends and rejects mixed sessions`, (t) => {
      const { roots, view, file } = fixture(t);
      unlinkSync(file);
      mkdirSync(roots[source], { recursive: true });
      writeFileSync(roots.exclude, JSON.stringify({ sessions: [`${source}:hide`] }));
      const path = join(roots[source], 'chat.jsonl');
      const log = (key, text) => lines(meta(key), { padding: 'x'.repeat(9000) }, user(text));
      const original = log('open', 'public');
      const replacement = log('hide', 'secret');
      writeFileSync(path, original);
      const read = () => view(id);
      const pinned = duringRead(path, () => appendFileSync(path, lines(user('later'))), read);
      assert.deepEqual(pinned.rows.map(r => [r.session, r.text]), [[session, 'public']]);
      assert.deepEqual(read().texts, ['public', 'later']);
      view();
      const cache = join(roots.cache, 'local.jsonl');
      const before = readFileSync(cache);
      for (const [reason, mutate] of [
        [/file was shortened while Archive was reading it/, () => fs.truncateSync(path, 0)],
        [/file was rewritten while Archive was reading it/, () => writeFileSync(path, replacement)],
        [/file was rewritten while Archive was reading it/, () => writeFileSync(path, replacement + lines(user('extra')))],
        [/file was rewritten while Archive was reading it/, () => {
          writeFileSync(path + '.new', replacement);
          fs.renameSync(path + '.new', path);
        }],
      ]) {
        writeFileSync(path, original);
        fs.utimesSync(path, 1000000000, 1000000000);
        assert.throws(() => duringRead(path, mutate, read), reason);
        assert.deepEqual(readFileSync(cache), before);
      }
      assert.deepEqual(view().rows, []);
      assert.throws(() => view(session), /not found/i);
    });
  }
}

test('changing exclusions invalidates cached prose and blocks direct expansion', (t) => {
  const { roots, view } = fixture(t);
  const session = view().rows[0].session;
  writeFileSync(roots.exclude, JSON.stringify({ sessions: ['pi:one'], labels: [] }));
  assert.deepEqual(view().rows, []);
  assert.throws(() => view(session), /excluded|disabled|not found/i);
  rmSync(roots.exclude);
  assert.deepEqual(view().texts, ['first']);
});

test('a pasted session field excludes only this host’s session from both views', (t) => {
  const { roots, view } = fixture(t);
  const peer = { session: 'remote:pi:one', source: 'pi', role: 'user', text: 'peer' };
  writeFileSync(join(roots.cache, 'peer.jsonl'), lines(peer));
  writeFileSync(roots.exclude, JSON.stringify({ sessions: [peer.session] }));
  const { rows } = view();
  assert.deepEqual(rows.map((r) => r.session), ['local:pi:one', peer.session]);
  const { session } = rows[0];
  writeFileSync(roots.exclude, JSON.stringify({ sessions: [session] }));
  assert.deepEqual(view().rows, [peer]);
  assert.throws(() => view(session), /not found/i);
});

test('malformed exclusion JSON names the file without quoting private rules', (t) => {
  const { roots, view } = fixture(t);
  writeFileSync(roots.exclude, '{"labels":[private]}');
  assert.throws(view, { name: 'Error',
    message: `exclude.json contains invalid JSON. Correct ${roots.exclude}, then retry.` });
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

test('large Pi projections respect a final escaped edit, line IDs and mixed UTF-8 batches', (t) => {
  const { file, view } = fixture(t);
  const text = '字🪶'.repeat(2400);
  const messages = Array.from({ length: 60 }, (_, i) => message(String(i), i + text));
  const privateRow = {
    type: 'message', id: 'secret', message: { role: 'assistant', content: [
      { type: 'text', text: 'hidden' }, { type: 'toolCall', id: 'call', arguments: { secret: true } },
    ] },
  };
  const edit = String.raw`{"type":"custom","type":"context_edi\u0074","targetId":"secret"}`;
  writeFileSync(file, lines(header, privateRow, ...messages, message(undefined, 'last')) + edit);
  const expected = [...messages.map((m) => m.message.content), 'last'];
  for (const session of [undefined, 'local:pi:one']) {
    const result = view(session);
    assert.deepEqual(result.texts, expected);
    assert.equal(result.rows.at(-1).id, 'line:63');
  }
  appendFileSync(file, '\n{"type":"message","message":{"role":"toolResult","content":bad}}\n');
  appendFileSync(file, '{"type":"session_info","name":bad}\n' + lines(message(undefined, 'after')));
  for (const session of [undefined, 'local:pi:one']) {
    const result = view(session);
    assert.deepEqual(result.texts, [...expected, 'after']);
    assert.equal(result.rows.at(-1).id, 'line:67');
  }
});

test('large appended ranges retain prior edits and restart on a late edit or missing ID', (t) => {
  const { file, view } = fixture(t);
  appendFileSync(file, lines({ type: 'context_edit', id: 'e', targetId: 'old' }));
  assert.deepEqual(view().texts, ['first']);
  const tool = { type: 'message', id: 't', message: { role: 'toolResult', content: 'x'.repeat(600000) } };
  appendFileSync(file, lines(tool, message('old', 'hidden'.repeat(100000))) + 'broken\n' + lines(message('v', 'second')));
  assert.deepEqual(view().texts, ['first', 'second']);
  appendFileSync(file, lines(tool, { type: 'context_edit', id: 'cut', targetId: 'u' }));
  assert.deepEqual(view().texts, ['second']);
  appendFileSync(file, lines(tool, message(undefined, 'third')));
  assert.deepEqual(view().rows.map((r) => r.id), ['v', 'line:11']);
});

function checkReads(t, file, read, passes = 1) {
  const { readSync } = fs, { ino } = statSync(file);
  let bytes = 0;
  const hook = t.mock.method(fs, 'readSync', (fd, ...args) => {
    const n = readSync(fd, ...args);
    if (fs.fstatSync(fd).ino === ino) bytes += n;
    return n;
  });
  syncBuiltinESMExports();
  try {
    const result = read();
    assert.equal(bytes, passes * statSync(file).size);
    return result;
  } finally {
    hook.mock.restore();
    syncBuiltinESMExports();
  }
}

test('Claude streams large tool results and prose once even with Pi and OpenCode labels', (t) => {
  const { roots, view } = fixture(t);
  writeFileSync(roots.exclude, JSON.stringify({ labels: ['private'] }));
  const file = join(roots.claude, 'chat.jsonl');
  const session = 'local:claude:chat';
  const result = 'x'.repeat(600000), large = 'y'.repeat(600000);
  writeFileSync(file, lines(
    { sessionId: 'chat', type: 'user', message: { role: 'user', content: 'main' } },
    { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', content: result }] } },
    { type: 'user', message: { role: 'user', content: large } },
  ));
  assert.deepEqual(checkReads(t, file, view).texts, ['first', 'main', large]);
  assert.deepEqual(checkReads(t, file, () => view(session)).texts, ['main', result, large]);
  writeFileSync(roots.exclude, JSON.stringify({ sessions: [session] }));
  assert.deepEqual(view().texts, ['first']);
  assert.throws(() => view(session), /not found/i);
});

test('copying adjacent cached ranges skips deletions and preserves subsequent offsets', (t) => {
  const { roots, view } = fixture(t);
  const file = (i) => join(roots.claude, i + '.jsonl');
  const save = (i, content) => writeFileSync(file(i), lines({ type: 'user', message: { role: 'user', content } }));
  for (let i = 0; i < 9; i++) save(i, String(i));
  const before = view();
  rmSync(file(2));
  save(5, 'five 字');
  const changed = checkReads(t, file(4), view, 0); // Copy the unchanged neighbor from cache without reading its source.
  assert.deepEqual(changed.texts, ['first', '0', '1', '3', '4', 'five 字', '6', '7', '8']);
  save(1, 'one');
  const again = view();
  rmSync(join(roots.cache, 'local.jsonl.meta'));
  assert.deepEqual(view().rows, again.rows);
  assert.notDeepEqual(before.stamp, changed.stamp);
});

test('a large tool log with sparse prose needs one pass, including late edits and renames', (t) => {
  const { roots, file, view } = fixture(t);
  writeFileSync(roots.exclude, JSON.stringify({ labels: ['blocked'] }));
  const row = { type: 'message', parentId: 'u', message: { role: 'assistant', content: [
    { type: 'thinking', thinkingSignature: 'x'.repeat(1 << 20) }, { type: 'text', text: 'résumé' },
  ] } };
  appendFileSync(file, lines({ type: 'session_info', name: 'Blocked' }, { ...row, id: 'hidden' }, row,
    { type: 'context_edit', targetId: 'hidden' }, { type: 'session_info', name: 'visible' }));
  assert.deepEqual(checkReads(t, file, view).rows.map(r => [r.id, r.text]), [['u', 'first'], ['line:5:2', 'résumé']]);
  appendFileSync(file, lines({ ...row, id: 'later' }));
  // One prefix verification plus one tail scan.
  assert.deepEqual(checkReads(t, file, view).texts, ['first', 'résumé', 'résumé']);
});

test('a different projection pass cannot publish under the metadata pass CRC', (t) => {
  const { roots, file, view } = fixture(t);
  view();
  const cache = join(roots.cache, 'local.jsonl');
  const before = readFileSync(cache);
  writeFileSync(file + '.new', lines(header, message('u', 'x'.repeat(600000)), { type: 'context_edit', targetId: 'u' }));
  fs.renameSync(file + '.new', file);
  const inode = statSync(file).ino;
  const read = fs.readSync;
  let passes = 0;
  const hook = t.mock.method(fs, 'readSync', (fd, buffer, offset, length, position) => {
    const n = read(fd, buffer, offset, length, position);
    if (position === 0 && fs.fstatSync(fd).ino === inode && ++passes === 2) {
      // Same size, timestamps and valid JSON, but the edit no longer matches.
      buffer[buffer.indexOf('"id":"u"') + 6] = 'v'.charCodeAt(0);
    }
    return n;
  });
  syncBuiltinESMExports();
  try {
    assert.throws(() => view(), /file was rewritten while Archive was reading it/);
  } finally {
    hook.mock.restore();
    syncBuiltinESMExports();
  }
  assert.equal(passes, 2);
  assert.deepEqual(readFileSync(cache), before);
  assert.deepEqual(view().texts, []);
});

test('a label-excluded Pi session still verifies its pinned input before publication', (t) => {
  const { roots, file, view } = fixture(t);
  writeFileSync(roots.exclude, JSON.stringify({ labels: ['blocked'] }));
  appendFileSync(file, lines({ type: 'session_info', name: 'Blocked' }));
  const replace = () => {
    writeFileSync(file + '.new', lines(header, message('v', 'replacement')));
    fs.renameSync(file + '.new', file);
  };
  assert.throws(() => duringRead(file, replace, view), /file was rewritten while Archive was reading it/);
  assert.deepEqual(view().texts, ['replacement']);
});

test('same-size exclusion edits invalidate both cached and appended prose despite matching timestamps', (t) => {
  const { roots, file, view } = fixture(t);
  appendFileSync(file, lines({ type: 'session_info', name: 'one' }));
  function exclude(label) {
    writeFileSync(roots.exclude, JSON.stringify({ labels: [label] }));
    fs.utimesSync(roots.exclude, 1000000000, 1000000000);
  }
  exclude('two');
  assert.deepEqual(view().texts, ['first']);
  exclude('one');
  assert.deepEqual(view().texts, []);
  exclude('two');
  assert.deepEqual(view().texts, ['first']);
  exclude('one');
  appendFileSync(file, lines(message('big', 'x'.repeat(600000))));
  assert.deepEqual(view().rows, []);
});

test('same-inode Pi title rewrite with restored mtime invalidates the warm index', (t) => {
  const { roots, file, view } = fixture(t);
  writeFileSync(roots.exclude, JSON.stringify({ labels: ['blocked'] }));
  function title(name) {
    writeFileSync(file, lines(header, message('u', 'first'), { type: 'session_info', name }));
    fs.utimesSync(file, 1000000000, 1000000000);
    const { ino, size, mtimeNs } = statSync(file, { bigint: true });
    return [ino, size, mtimeNs];
  }
  const original = title('Neutral');
  const before = view();
  assert.deepEqual(before.texts, ['first']);
  assert.deepEqual(view().stamp, before.stamp);
  assert.deepEqual(title('Blocked'), original);
  assert.throws(() => view('local:pi:one'), /not found/i);
  assert.deepEqual(view().rows, []);
  unlinkSync(join(roots.cache, 'local.jsonl.meta'));
  assert.deepEqual(view().rows, []);
});

test('OpenCode tracks committed WAL changes through database and directory links', (t) => {
  const { roots, view } = fixture(t);
  const path = roots.opencode;
  mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  try {
    db.exec(`PRAGMA journal_mode=WAL;
      CREATE TABLE session (id, directory, title, parent_id, time_created);
      CREATE TABLE message (id, session_id, data, time_created);
      CREATE TABLE part (id, message_id, data, time_created);
      INSERT INTO session VALUES ('s', NULL, 'open', NULL, 0);
      INSERT INTO message VALUES ('m', 's', '{"role":"user"}', 1);
      INSERT INTO part VALUES ('p', 'm', '{"type":"text","text":"visible"}', 2);`);
    writeFileSync(roots.exclude, JSON.stringify({ labels: ['blocked'] }));
    const link = join(roots.cache, 'file.db'), dir = join(roots.cache, 'dir');
    symlinkSync(path, link);
    symlinkSync(dirname(path), dir);
    const session = 'local:opencode:s';
    for (const opencode of [link, join(dir, 'opencode.db'), path]) {
      const profile = { ...roots, opencode };
      db.exec("UPDATE session SET title = 'open'");
      const before = view(undefined, profile);
      assert.deepEqual(before.texts, ['first', 'visible']);
      assert.deepEqual(view(undefined, profile).stamp, before.stamp);
      assert.deepEqual(view(session, profile).texts, ['visible']);
      db.exec("UPDATE session SET title = ' Blocked '");
      assert.throws(() => view(session, profile), /not found/i);
      const after = view(undefined, profile);
      assert.deepEqual(after.texts, ['first']);
      unlinkSync(join(roots.cache, 'local.jsonl.meta'));
      assert.deepEqual(view(undefined, profile).rows, after.rows);
    }
    db.exec('ALTER TABLE session DROP COLUMN title');
    for (const id of [undefined, session]) assert.throws(() => view(id), /opencode.*no such column: title/i);
  } finally {
    db.close();
  }
});

test('invalid exclusion shapes fail before cold or warm publication and direct lookup', (t) => {
  const { roots, view } = fixture(t);
  const session = 'local:pi:one';
  const policy = (rules) => writeFileSync(roots.exclude, JSON.stringify(rules));
  for (const warm of [false, true]) {
    policy({});
    const before = warm && view();
    for (const rules of [null, [], { session: [session] }, { sessions: 'pi:one' }, { labels: 'private' },
      { labels: [1] }, { sessions: [null] }, { sessions: ['one'] }, { sessions: ['pi:'] }, { sessions: ['private:one'] }]) {
      policy(rules);
      for (const id of [session, undefined]) {
        assert.throws(() => view(id), (e) => e.message.includes(`Correct ${roots.exclude}, then retry.`) && !/private/.test(e.message.replace(roots.exclude, '')));
      }
    }
    if (!warm) assert.equal(fs.existsSync(join(roots.cache, 'local.jsonl')), false);
    else {
      policy({});
      assert.deepEqual(view(), before);
      assert.deepEqual(view(session).texts, ['first']);
    }
  }
});

test('colon-bearing IDs retain both source and host matching', (t) => {
  const { file, roots, view } = fixture(t);
  writeFileSync(file, lines({ ...header, id: 'one:two' }, message('u', 'first')));
  const session = 'local:pi:one:two';
  writeFileSync(roots.exclude, JSON.stringify({ sessions: ['remote:pi:one:two', 'claude:one:two'] }));
  assert.equal(view().rows[0].session, session);
  assert.deepEqual(view(session).texts, ['first']);
  for (const rule of [session, 'pi:one:two']) {
    writeFileSync(roots.exclude, JSON.stringify({ sessions: [rule] }));
    assert.deepEqual(view().rows, []);
    assert.throws(() => view(session), /not found/i);
  }
});

test('warm detail skips unrelated bodies but detects IDs rewritten in place', t => {
  const { roots, view } = fixture(t);
  const file = join(roots.pi, 'other.jsonl');
  const rewrite = id => {
    writeFileSync(file, lines({ ...header, id }, message('v', 'other')));
    fs.utimesSync(file, 1000000000, 1000000000);
  };
  rewrite('two');
  view();
  const read = () => view('local:pi:one');
  assert.deepEqual(checkReads(t, file, read, 0).texts, ['first']);
  rewrite('one');
  assert.throws(read, /Multiple pi sessions use the ID/);
});

test('Pi detail distinguishes eligible duplicate IDs across projects before and after indexing', async (t) => {
  const { SessionManager } = await import('@earendil-works/pi-coding-agent');
  const { roots, file, view, home } = fixture(t);
  unlinkSync(file);
  function save(name) {
    const manager = SessionManager.create(join(home, name), join(roots.pi, name), { id: 'daily' });
    manager.appendSessionInfo(name);
    manager.appendMessage({ role: 'user', content: name, timestamp: 0 });
    manager.appendMessage({ role: 'assistant', timestamp: 1, stopReason: 'toolUse',
      content: [{ type: 'toolCall', id: name, name: 'demo', arguments: { name } }] });
    return manager.getSessionFile();
  }
  const a = save('a'), b = save('b');
  const session = 'local:pi:daily';
  const ambiguous = () => assert.throws(() => view(session), /Multiple pi sessions use the ID/);
  ambiguous();
  assert.deepEqual(view().rows.map(r => [r.session, r.text]).sort(), [[session, 'a'], [session, 'b']]);
  ambiguous();
  for (const [hidden, visible] of [['a', 'b'], ['b', 'a']]) {
    const detail = () => view(session).rows.map(r => r.text ?? r.arguments);
    writeFileSync(roots.exclude, JSON.stringify({ labels: [hidden] }));
    assert.deepEqual(detail(), [visible, { name: visible }]);
    assert.deepEqual(view().texts, [visible]);
    assert.deepEqual(detail(), [visible, { name: visible }]);
  }
  unlinkSync(roots.exclude);
  unlinkSync(a);
  assert.deepEqual(view().texts, ['b']);
  assert.equal(view(session).rows[1].callId, 'b');
  save('c');
  ambiguous();
  unlinkSync(b);
  assert.equal(view(session).rows[1].callId, 'c');
});

test('Pi session override replaces recursive discovery with a flat store, including linked profiles', (t) => {
  const { roots, home, view } = fixture(t);
  const custom = join(home, 'custom');
  mkdirSync(custom);
  symlinkSync(custom, join(home, 'alias'));
  const profile = (env) => ({ ...locations(home, env), host: roots.host });
  const env = { PI_CODING_AGENT_DIR: '~/.pi/agent' };
  const flat = profile({ ...env, PI_CODING_AGENT_SESSION_DIR: '~/alias' });
  const relativeRoot = profile({ PI_CODING_AGENT_SESSION_DIR: relative(process.cwd(), custom) });
  assert.deepEqual(view(undefined, profile(env)).texts, ['first']);
  assert.deepEqual(view(undefined, flat).rows, []);
  assert.throws(() => view('local:pi:one', flat), /not found/i);
  mkdirSync(join(custom, 'nested'));
  writeFileSync(join(custom, 'nested', 'n.jsonl'), lines({ ...header, id: 'nested' }, message('n', 'nested')));
  writeFileSync(join(custom, 'flat.jsonl'), lines({ ...header, id: 'direct' }, message('d', 'direct')));
  assert.deepEqual(view(undefined, { ...roots, pi: custom }).texts.sort(), ['direct', 'nested']);
  assert.throws(() => view('local:pi:nested', flat), /not found/i);
  const direct = view(undefined, flat);
  assert.deepEqual(direct.texts, ['direct']);
  assert.deepEqual(view(undefined, relativeRoot), direct);
  assert.deepEqual(view(undefined, profile({ PI_CODING_AGENT_SESSION_DIR: pathToFileURL(custom).href })), direct);
  assert.deepEqual(view('local:pi:direct', relativeRoot).texts, ['direct']);
  assert.deepEqual(view().texts, ['first']);
});

test('Pi detail preserves interruptions; cached and fresh prose omit diagnostics and edited failures', t => {
  const { roots, file, view } = fixture(t);
  const reply = (id, stopReason, content) => ({ type: 'message', id,
    message: { role: 'assistant', content, stopReason, errorMessage: 'diagnostic' } });
  appendFileSync(file, lines(reply('retry', 'error', 'discarded'), { type: 'context_edit', targetId: 'retry' }));
  assert.deepEqual(view().texts, ['first']);
  appendFileSync(file, lines(
    reply('failed', 'error', []),
    reply('partial', 'aborted', [{ type: 'thinking', thinking: 'hidden' }, { type: 'text', text: 'fragment' },
      { type: 'toolCall', id: 'tool', name: 'read' }]),
    reply('cut', 'length', 'short'), { type: 'branch_summary', id: 'branch', summary: 'local summary' },
  ));
  const prose = view().rows;
  assert.deepEqual(prose.map(r => [r.id, r.text, r.stopReason]), [
    ['u', 'first', undefined], ['partial:2', 'fragment', 'aborted'], ['cut', 'short', 'length'],
  ]);
  assert.doesNotMatch(JSON.stringify(prose), /hidden|diagnostic|summary/);
  unlinkSync(join(roots.cache, 'local.jsonl.meta'));
  assert.deepEqual(view().rows, prose);
  const detail = view('local:pi:one').rows;
  assert.doesNotMatch(JSON.stringify(detail), /hidden|discarded/);
  assert.deepEqual(detail.slice(1).map(r => [r.id, r.role, r.stopReason, r.errorMessage]), [
    ['failed', 'assistant', 'error', 'diagnostic'], ['partial:2', 'assistant', 'aborted', undefined],
    ['partial:3', 'toolCall', 'aborted', 'diagnostic'], ['cut', 'assistant', 'length', 'diagnostic'],
    ['branch', 'branchSummary', undefined, undefined],
  ]);
});
