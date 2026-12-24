// A run can end while the tool is still creating its private directory.
import assert from 'node:assert/strict';
import { existsSync, readdirSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { createEventBus, SessionManager } from '@earendil-works/pi-coding-agent';
import archive from '../../extensions/archive.ts';

for (const event of ['session_tree', 'agent_end', 'session_shutdown']) {
  test(`${event} before the export directory exists expires the call without starting a worker`, async t => {
    const home = await mkdtemp(join(tmpdir(), 'pi-archive-reset-'));
    t.after(() => rm(home, { recursive: true, force: true }));
    // Edit the real environment: homedir() ignores a replaced process.env object.
    // Node runs this file in its own process.
    for (const key of Object.keys(process.env)) if (key !== 'PATH') delete process.env[key];
    Object.assign(process.env, { HOME: home, XDG_CACHE_HOME: join(home, 'cache') });
    assert.equal(homedir(), home, 'must never read real conversations');
    const cache = join(home, 'cache/pi-global-memory');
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
