import assert from 'node:assert/strict';
import { execFileSync, fork } from 'node:child_process';
import { once } from 'node:events';
import fs, {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { locations, materialize } from '../../src/archive/archive.mjs';

const peerRow = (text) => JSON.stringify({ session: 'remote:pi:two', role: 'user', text }) + '\n';
const meta = (path) => JSON.parse(readFileSync(path + '.meta', 'utf8'));
const texts = (path) => readFileSync(path, 'utf8').split('\n').filter(Boolean).map((s) => JSON.parse(s).text);

function fixture(t) {
  const home = mkdtempSync(join(tmpdir(), 'archive-publication-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const roots = locations(home, {});
  for (const dir of [roots.pi, roots.cache, dirname(roots.exclude)]) mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(roots.pi, 'one.jsonl'),
    '{"type":"session","id":"one"}\n{"type":"message","id":"u","message":{"role":"user","content":"local"}}\n',
  );
  const peer = join(roots.cache, 'peer.jsonl');
  writeFileSync(peer, peerRow('peer'));
  const work = () => mkdtempSync(join(roots.cache, 'read-'));
  const view = () => materialize(roots, work());
  function start(pauseAt) {
    const args = pauseAt ? [work(), pauseAt] : [work()];
    const child = fork(new URL('./publication-child.mjs', import.meta.url), args, {
      env: { HOME: home, USERPROFILE: home, TMPDIR: home },
      execArgv: [],
    });
    const exit = once(child, 'exit');
    const message = Promise.race([
      once(child, 'message').then(([result]) => result),
      exit.then(() => assert.fail('Publisher exited without a message.')),
    ]);
    return { child, message, exit };
  }
  return { roots, peer, view, start };
}

test('a busy writer yields during admission and resumes after release', t => {
  const { roots, view } = fixture(t);
  const writer = new DatabaseSync(join(roots.cache, 'refresh.lock'));
  t.after(() => writer.close());
  writer.exec('BEGIN IMMEDIATE');
  const { exec } = DatabaseSync.prototype;
  let attempts = 0, started;
  t.mock.method(DatabaseSync.prototype, 'exec', function (sql) {
    if (sql === 'BEGIN IMMEDIATE') {
      if (++attempts === 1) started = performance.now();
      else {
        assert(performance.now() - started >= 25, 'polled the busy writer too frequently');
        writer.exec('ROLLBACK');
      }
    }
    return exec.call(this, sql);
  });
  assert.deepEqual(texts(view().path), ['local', 'peer']);
  assert.equal(attempts, 2);
});

// Swapping a regular file changes ctime. Move only the link so restoring the
// original peer really does restore its exact source version.
function linkedPeer(peer) {
  renameSync(peer, peer + '.source');
  symlinkSync(peer + '.source', peer);
}

for (const layer of ['local', 'global']) {
  test(layer + ' publication recovers after a writer dies between data and metadata renames', async (t) => {
    const { roots, peer, view, start } = fixture(t);
    const path = join(roots.cache, layer + '.jsonl');
    const local = layer === 'local';
    if (local) writeFileSync(roots.exclude, JSON.stringify({ sessions: ['pi:one'] }));
    if (!local) linkedPeer(peer);
    const pinned = view();
    const expected = local ? ['peer'] : ['local', 'peer'];
    const before = meta(path);
    const inode = statSync(path).ino;
    const input = local ? roots.exclude : peer;
    renameSync(input, input + '.old');
    if (!local) writeFileSync(peer, peerRow('temporary'));

    const writer = start(path);
    try {
      assert.equal(await writer.message, 'renamed');
      assert.notEqual(statSync(path).ino, inode);
      assert.deepEqual(meta(path), before);
      assert.deepEqual(texts(pinned.path), expected);
      assert.deepEqual(texts(path), local ? ['local'] : ['local', 'temporary']);
      const lock = new DatabaseSync(join(roots.cache, 'refresh.lock'), { timeout: 0 });
      try {
        assert.throws(() => lock.exec('BEGIN IMMEDIATE'), /locked/);
      } finally {
        lock.close();
      }
    } finally {
      writer.child.kill('SIGKILL');
      await writer.exit;
    }
    assert.deepEqual(await writer.exit, [null, 'SIGKILL']);
    // Restore the exact input inode so the *old* index matches every source.
    // Only the data/index mismatch reveals the incomplete publication.
    renameSync(input + '.old', input);
    const restart = start();
    const result = await restart.message;
    assert.deepEqual(await restart.exit, [0, null]);
    assert.deepEqual(texts(result.path), expected);
    assert.equal(result.count, expected.length);
    assert.deepEqual(texts(pinned.path), expected);
    assert.deepEqual(texts(path), local ? [] : expected);
    assert.equal(meta(join(roots.cache, 'global.jsonl')).local, meta(join(roots.cache, 'local.jsonl')).stamp);
    assert.equal(statSync(view().path).ino, statSync(result.path).ino);
  });
}

// Swap the file after the cache lookup took its stamp, then restore the
// original inode. A path-based stamp would let the temporary bytes survive.
function duringSwap(t, path, replacement, read) {
  linkSync(path, path + '.old');
  writeFileSync(path + '.new', replacement);
  const originalStat = fs.statSync;
  let swapped = false;
  const hook = t.mock.method(fs, 'statSync', (file, ...args) => {
    const result = originalStat(file, ...args);
    if (!swapped && file === path) {
      renameSync(path + '.new', path);
      swapped = true;
    }
    return result;
  });
  syncBuiltinESMExports();
  try {
    read();
  } finally {
    hook.mock.restore();
    syncBuiltinESMExports();
    renameSync(path + '.old', path);
  }
  assert.ok(swapped);
}

test('a policy swap cannot cache unrestricted rows under an earlier exclusion policy', (t) => {
  const { roots, view } = fixture(t);
  writeFileSync(roots.exclude, JSON.stringify({ sessions: ['pi:one'] }));
  duringSwap(t, roots.exclude, '{}', () => assert.throws(view, /exclude\.json changed while Archive was reading it/));
  assert.deepEqual(texts(view().path), ['peer']);
});

test('a peer swapped between lookup and open cannot poison a later rollback', (t) => {
  const { peer, view } = fixture(t);
  linkedPeer(peer);
  duringSwap(t, peer, peerRow('temporary'), () => {
    assert.deepEqual(texts(view().path), ['local', 'temporary']);
  });
  assert.deepEqual(texts(view().path), ['local', 'peer']);
});

test('removing a peer retires the combined cache, not pinned readers', t => {
  const { roots, peer, view } = fixture(t);
  const pinned = view();
  rmSync(peer);
  writeFileSync(roots.exclude, JSON.stringify({ sessions: ['pi:one'] }));
  assert.equal(view().count, 0);
  for (const file of ['global.jsonl', 'global.jsonl.meta']) assert(!existsSync(join(roots.cache, file)));
  assert.deepEqual(texts(pinned.path), ['local', 'peer']);
});

test('only complete peer rows enter the combined cache', t => {
  const { roots, peer, view } = fixture(t);
  const global = join(roots.cache, 'global.jsonl');
  const pinned = view();
  for (const bad of ['\n', '{"private":', 'private\n', Buffer.from([34, 255, 34])]) {
    writeFileSync(peer, Buffer.concat([Buffer.from(peerRow('ok')), Buffer.from(bad)]));
    assert.throws(view, { message: `Invalid JSON in peer.jsonl at row 2. Replace ${peer} with a new export from the other computer.` });
    assert.equal(statSync(global).ino, statSync(pinned.path).ino);
  }
  const text = 'x'.repeat(8191 - peerRow('').indexOf('""') - 1) + '界';
  writeFileSync(peer, peerRow(text) + peerRow('last').trimEnd());
  assert.equal(view().count, 3);
  assert.deepEqual(texts(global), ['local', text, 'last']);
  writeFileSync(roots.exclude, JSON.stringify({ sessions: ['pi:one'] }));
  assert.equal(view().count, 2);
  assert.deepEqual(texts(global), [text, 'last']);
});

test('an isolated CLI export stays separate from ordinary refreshes and peers', t => {
  const { roots, view } = fixture(t);
  const home = dirname(dirname(roots.cache));
  mkdirSync(roots.codex, { recursive: true });
  writeFileSync(join(roots.codex, 'one.jsonl'),
    '{"type":"session_meta","payload":{"id":"log"}}\n' +
    '{"type":"response_item","payload":{"type":"message","role":"user","content":"omitted"}}\n');
  const transfer = mkdtempSync(join(home, 'export-'));
  const env = { HOME: home, USERPROFILE: home, XDG_CACHE_HOME: transfer, CODEX_HOME: join(home, 'empty') };
  const cli = join(import.meta.dirname, '../../src/archive/export.mjs');
  const file = join(transfer, 'pi-global-memory/local.jsonl');
  const report = execFileSync(process.execPath, [cli], { env, encoding: 'utf8' });
  assert.equal(report, `Rows exported: 1\nFile: ${file}\n`);
  const reviewed = readFileSync(file);
  assert.deepEqual(texts(file), ['local']);
  assert.deepEqual(texts(view().path).sort(), ['local', 'omitted', 'peer']);
  execFileSync(process.execPath, [cli], { env: { ...env, XDG_CACHE_HOME: dirname(roots.cache), PI_CODING_AGENT_SESSION_DIR: join(home, 'empty') } });
  assert.deepEqual(texts(join(roots.cache, 'local.jsonl')), []);
  assert.deepEqual(readFileSync(file), reviewed);
});
