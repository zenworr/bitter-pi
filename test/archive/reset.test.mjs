// A run can end while the tool is still creating its private directory.
import assert from 'node:assert/strict';
import { errorMonitor, once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, join, relative } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as sleep } from 'node:timers/promises';
import test, { after } from 'node:test';

// Redirect every location Archive can read or write, and nothing else. Assign to
// the real process.env: homedir() and workers ignore a replacement object.
const home = mkdtempSync(join(tmpdir(), 'pi-archive-reset-'));
const roots = {
  HOME: home, USERPROFILE: home,
  XDG_CACHE_HOME: join(home, 'cache'), XDG_CONFIG_HOME: join(home, 'config'), XDG_DATA_HOME: join(home, 'data'),
  PI_CODING_AGENT_DIR: join(home, 'pi'), CLAUDE_CONFIG_DIR: join(home, 'claude'), CODEX_HOME: join(home, 'codex'),
};
const original = [...Object.keys(roots), 'PI_CODING_AGENT_SESSION_DIR'].map(key => [key, process.env[key]]);
after(() => {
  for (const [key, value] of original) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(home, { recursive: true, force: true });
});
Object.assign(process.env, roots);
delete process.env.PI_CODING_AGENT_SESSION_DIR;
assert.equal(homedir(), home, 'must never read real conversations');
// Load Pi and Archive only once the check above has passed.
const { createEventBus, SessionManager } = await import('@earendil-works/pi-coding-agent');
const { default: archive, createArchive } = await import('../../extensions/archive.ts');

function load(name, register = archive) {
  process.env.XDG_CACHE_HOME = join(home, name); // Start each case with an empty cache.
  const handlers = {}, events = createEventBus(), exported = [];
  let tool;
  events.on('bitter-pi:archive:exported', e => { exported.push(e); });
  register({ events, on(name, fn) { (handlers[name] ??= []).push(fn); }, registerTool(t) { tool = t; } });
  const ctx = { sessionManager: SessionManager.inMemory(home) };
  return {
    ctx, exported,
    cache: join(home, name, 'pi-global-memory'),
    emit: event => Promise.all(handlers[event].map(fn => fn({}, {}))),
    execute: signal => tool.execute('call', {}, signal, undefined, ctx),
  };
}
function lock(path) {
  const db = new DatabaseSync(path, { timeout: 0 });
  try { db.exec('BEGIN EXCLUSIVE'); } catch (e) { db.close(); throw e; }
  return db;
}
function locked(path) {
  try { lock(path).close(); return false; }
  catch (error) {
    if (error.errcode === 5) return true; // SQLITE_BUSY
    throw error;
  }
}

test('relative XDG paths warn the user without changing Archive results or locations', async (t) => {
  const { ctx, execute, cache } = load('relative');
  t.after(() => Object.assign(process.env, roots));
  const notices = [];
  ctx.hasUI = true;
  ctx.ui = { notify: (message, level) => notices.push({ message, level }) };
  await execute();
  assert.deepEqual(notices, []);
  for (const key of ['XDG_CONFIG_HOME', 'XDG_CACHE_HOME'])
    process.env[key] = relative(process.cwd(), process.env[key]);
  const { content, structuredContent } = await execute();
  assert.deepEqual(JSON.parse(content[0].text), structuredContent);
  assert.equal(structuredContent.count, 0);
  assert.equal(dirname(dirname(structuredContent.path)), join(process.env.XDG_CACHE_HOME, 'pi-global-memory'));
  assert(existsSync(join(cache, 'local.jsonl')));
  assert.deepEqual(notices.map(n => n.level), ['warning', 'warning']);
  assert.match(notices[0].message, /XDG_CONFIG_HOME.*exclusions/);
  assert.match(notices[1].message, /XDG_CACHE_HOME.*cached/);
});

for (const event of ['session_tree', 'agent_settled', 'session_shutdown']) {
  test(`${event} before the export directory exists expires the call without starting a worker`, async () => {
    const { cache, emit, execute, exported } = load(event);
    const reset = () => emit(event);

    const pending = assert.rejects(execute(), /Archive export stopped because the run ended/);
    await reset();
    await pending;
    assert.deepEqual(readdirSync(cache), [], 'no export directory, and no worker touched the cache');
    assert.deepEqual(exported, []);

    // Only the interrupted call expires.
    const { structuredContent } = await execute();
    assert.equal(structuredContent.count, 0);
    assert(existsSync(structuredContent.path));
    assert.equal(exported.length, 1);
    await reset();
    assert.equal(existsSync(dirname(structuredContent.path)), false);
  });
}

test('caller abort before directory creation does not launch a worker', async (t) => {
  const { cache, execute, exported } = load('cancel');
  const started = t.mock.fn();
  process.on('worker', started);
  t.after(() => process.off('worker', started));
  const abort = new AbortController();
  const pending = assert.rejects(execute(abort.signal), { name: 'AbortError' });
  abort.abort();
  await pending;
  assert.equal(started.mock.callCount(), 0);
  assert.deepEqual(readdirSync(cache), []);
  assert.deepEqual(exported, []);
});

test('two registrations of one scoped factory share a cache but not export lifetimes', async () => {
  const cache = join(home, 'shared');
  const factory = createArchive({ cache });
  const a = load('a', factory), b = load('b', factory);
  const first = (await a.execute()).structuredContent.path;
  const second = (await b.execute()).structuredContent.path;
  assert.equal(dirname(dirname(first)), cache);
  assert.equal(dirname(dirname(second)), cache);
  await a.emit('session_shutdown');
  assert(!existsSync(first));
  assert(existsSync(second));
  await b.emit('agent_settled');
  assert(!existsSync(second));
});

test('a reset stops a running worker before returning, and leaves other sessions alone', async (t) => {
  const { cache, emit, execute, exported } = load('running');
  const other = load('running');
  const kept = (await other.execute()).structuredContent.path;
  // A locked OpenCode database holds the worker inside its refresh.
  mkdirSync(join(roots.XDG_DATA_HOME, 'opencode'), { recursive: true });
  const database = join(roots.XDG_DATA_HOME, 'opencode/opencode.db');
  const seed = new DatabaseSync(database);
  seed.exec('CREATE TABLE seed (id)');
  seed.close();
  const held = lock(database);
  try {
    const pending = assert.rejects(execute(), /^Error: Archive export stopped because the run ended, the branch changed or the session closed\. Run Archive again\.$/);
    const refresh = join(cache, 'refresh.lock');
    await t.waitFor(() => assert(locked(refresh)), { interval: 5, timeout: 5000 });
    await emit('session_shutdown');
    assert.equal(locked(refresh), false, 'the stopped worker released the shared lock');
    assert.deepEqual(readdirSync(cache).filter(name => name.startsWith('read-')), [basename(dirname(kept))]);
    await pending;
    assert.deepEqual(exported, []);
  } finally {
    held.close();
    rmSync(database);
  }
  assert(existsSync(kept));
  assert.equal((await execute()).structuredContent.count, 0);
  await Promise.all([emit('session_shutdown'), other.emit('session_shutdown')]);
});

test('caller abort stops a worker waiting for admission without releasing the other writer', async () => {
  const { cache, execute, exported } = load('waiting');
  mkdirSync(cache, { recursive: true });
  const held = lock(join(cache, 'refresh.lock'));
  const abort = new AbortController();
  try {
    const started = once(process, 'worker');
    const pending = assert.rejects(execute(abort.signal), { name: 'AbortError' });
    const [worker] = await started;
    await once(worker, 'online');
    await sleep(100); // Let the worker enter BEGIN IMMEDIATE.
    abort.abort();
    await once(worker, 'exit', { signal: AbortSignal.timeout(2000) });
    await pending;
    assert.deepEqual(readdirSync(cache).filter(name => name.startsWith('read-')), []);
    assert.deepEqual(exported, []);
  } finally {
    held.close();
  }
});

test('a malformed peer does not publish an export or emit success', async () => {
  const { cache, execute, exported } = load('malformed');
  mkdirSync(cache, { recursive: true });
  writeFileSync(join(cache, 'peer.jsonl'), '{"private peer text":');
  await assert.rejects(execute(), error => {
    assert.match(error.message, /peer/i);
    assert.doesNotMatch(error.message, /private peer text/);
    return true;
  });
  assert.deepEqual(readdirSync(cache).filter(name => name.startsWith('read-')), []);
  assert.deepEqual(exported, []);
});

test('cancellation while a worker error is queued leaves the error handled', async () => {
  const { cache, execute, exported } = load('queued-error');
  mkdirSync(cache, { recursive: true });
  writeFileSync(join(cache, 'peer.jsonl'), 'incomplete');
  const abort = new AbortController();
  const started = once(process, 'worker');
  const pending = assert.rejects(execute(abort.signal), { name: 'AbortError' });
  const [worker] = await started;
  worker.once(errorMonitor, () => abort.abort()); // Cancel immediately before dispatch.
  await pending;
  assert.deepEqual(exported, []);
});

test('session parse errors name the source without quoting its contents', async () => {
  const { execute, exported } = load('damaged');
  const dir = join(roots.CODEX_HOME, 'sessions');
  mkdirSync(dir, { recursive: true });
  const file = join(dir, 'damaged.jsonl');
  writeFileSync(file, '{}\nprivate text\n');
  try {
    await assert.rejects(execute(), error => {
      assert.match(error.message, /codex.*damaged\.jsonl.*Invalid session record/);
      assert.doesNotMatch(error.message, /private text/);
      return true;
    });
    assert.deepEqual(exported, []);
  } finally {
    rmSync(file);
  }
});

test('an export reads the profile that was active when it was called', async () => {
  const { cache, emit, execute } = load('profile');
  for (const name of ['pi', 'later/.pi/agent']) {
    const dir = join(home, name, 'sessions');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'one.jsonl'), [
      { type: 'session', id: 'one' }, { type: 'message', id: 'u', message: { role: 'user', content: name } },
    ].map(r => JSON.stringify(r) + '\n').join(''));
  }
  const later = { HOME: join(home, 'later'), USERPROFILE: join(home, 'later') };
  try {
    process.env.PI_CODING_AGENT_SESSION_DIR = join(roots.PI_CODING_AGENT_DIR, 'sessions');
    process.env.PI_CODING_AGENT_DIR = join(home, 'later/.pi/agent');
    const pending = execute();
    delete process.env.PI_CODING_AGENT_SESSION_DIR;
    Object.assign(process.env, later, { XDG_CACHE_HOME: join(home, 'later/cache') });
    const { path } = (await pending).structuredContent;
    assert(path.startsWith(cache));
    assert.equal(JSON.parse(readFileSync(path, 'utf8')).text, 'pi');
    delete process.env.PI_CODING_AGENT_DIR;
    const next = execute();
    Object.assign(process.env, roots);
    assert.equal(JSON.parse(readFileSync((await next).structuredContent.path, 'utf8')).text, 'later/.pi/agent');
  } finally {
    Object.assign(process.env, roots);
    await emit('session_shutdown');
  }
});
