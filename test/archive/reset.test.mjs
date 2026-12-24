// A run can end while the tool is still creating its private directory.
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test, { after } from 'node:test';

// Redirect every location Archive can read or write, and nothing else. Assign to
// the real process.env: homedir() and workers ignore a replacement object.
const home = mkdtempSync(join(tmpdir(), 'pi-archive-reset-'));
const roots = {
  HOME: home, USERPROFILE: home,
  XDG_CACHE_HOME: join(home, 'cache'), XDG_CONFIG_HOME: join(home, 'config'), XDG_DATA_HOME: join(home, 'data'),
  PI_CODING_AGENT_DIR: join(home, 'pi'), CLAUDE_CONFIG_DIR: join(home, 'claude'), CODEX_HOME: join(home, 'codex'),
};
const original = Object.keys(roots).map(key => [key, process.env[key]]);
after(() => {
  for (const [key, value] of original) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(home, { recursive: true, force: true });
});
Object.assign(process.env, roots);
assert.equal(homedir(), home, 'must never read real conversations');
// Load Pi and Archive only once the check above has passed.
const { createEventBus, SessionManager } = await import('@earendil-works/pi-coding-agent');
const { default: archive } = await import('../../extensions/archive.ts');

for (const event of ['session_tree', 'agent_end', 'session_shutdown']) {
  test(`${event} before the export directory exists expires the call without starting a worker`, async () => {
    process.env.XDG_CACHE_HOME = join(home, event); // Start each case with an empty cache.
    const cache = join(home, event, 'pi-global-memory');
    const handlers = {}, exported = [], events = createEventBus();
    let tool;
    events.on('bitter-pi:archive:exported', e => { exported.push(e); });
    archive({ events, on(name, fn) { (handlers[name] ??= []).push(fn); }, registerTool(t) { tool = t; } });
    const reset = () => Promise.all(handlers[event].map(fn => fn({}, {})));
    const ctx = { sessionManager: SessionManager.inMemory(home) };
    const execute = () => tool.execute('call', {}, undefined, undefined, ctx);

    const pending = assert.rejects(execute(), /Archive request expired/);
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
