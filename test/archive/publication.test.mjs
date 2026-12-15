import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import fs, {
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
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

for (const layer of ['local', 'global']) {
  test(layer + ' publication recovers after a writer dies between data and metadata renames', async (t) => {
    const { roots, peer, view, start } = fixture(t);
    const path = join(roots.cache, layer + '.jsonl');
    const local = layer === 'local';
    if (local) writeFileSync(roots.exclude, JSON.stringify({ sessions: ['pi:one'] }));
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
  duringSwap(t, roots.exclude, '{}', () => assert.throws(view, /Exclusions changed/));
  assert.deepEqual(texts(view().path), ['peer']);
});

test('a peer swapped between lookup and open cannot poison a later rollback', (t) => {
  const { peer, view } = fixture(t);
  duringSwap(t, peer, peerRow('temporary'), () => {
    assert.deepEqual(texts(view().path), ['local', 'temporary']);
  });
  assert.deepEqual(texts(view().path), ['local', 'peer']);
});
