import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import os, { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { test } from 'node:test';
import { cleanupSessionResources } from '@earendil-works/pi-ai';
import computer from '../../src/computer/index.ts';
import { run } from '../../src/computer/setup.mjs';

test('setup accepts only explicit local actions; help does not require a desktop', async () => {
  assert.match(await run(['--help']), /bitter-pi computer .*uninstall/);
  for (const args of [['on'], ['open', 'uninstall'], ['--help', 'open']]) {
    await assert.rejects(run(args), /Usage:/);
  }
});

test('SSH takes precedence over a display; headless Linux points back to the desktop', async t => {
  t.mock.property(process, 'env', { SSH_CONNECTION: 'ssh', WAYLAND_DISPLAY: 'wayland-0' });
  assert.match(await run([]), /Desktop access is on.*immediately.*bitter-pi connect HOST computer/s);
  if (process.platform === 'linux') {
    delete process.env.SSH_CONNECTION;
    delete process.env.WAYLAND_DISPLAY;
    assert.match(await run([]), /KDE Plasma.*GNOME on Wayland.*Python 3\.13.*bitter-pi connect HOST computer/s);
  }
});

test('/computer sends setup help and errors only to the human', async () => {
  const commands = {}, tools = [], messages = [];
  computer({ on() {}, registerTool(tool) { tools.push(tool.name); },
    registerCommand(name, command) { commands[name] = command; } });
  assert.deepEqual(tools, ['computer']);
  const ctx = { hasUI: true, mode: 'tui', ui: { setStatus() {}, notify: (...args) => messages.push(args) } };
  await assert.rejects(commands.computer.handler('', { ...ctx, mode: 'rpc' }), /interactive Pi/);
  await assert.rejects(commands.computer.handler('', { ...ctx, hasUI: false }), /interactive Pi/);
  await commands.computer.handler(' --help ', ctx);
  await commands.computer.handler('open   on', ctx);
  const usage = await run(['--help']);
  assert.deepEqual(messages, [[usage, 'info'], [usage, 'error']]);
});

// Pi rejects a captured ctx once its session is replaced, reloaded or disposed.
for (const close of ['session_shutdown', 'disposal', 'agent_end']) for (const outcome of ['installed', 'failed']) {
  test(`Mac build ${outcome} after ${close}`, async t => {
    const home = realpathSync(mkdtempSync(join(tmpdir(), 'bp mac ')));
    t.after(() => rmSync(home, { recursive: true, force: true }));
    // os.homedir() reads the native environment, not a replacement process.env object.
    for (const [key, value] of Object.entries({ HOME: home, SSH_CONNECTION: undefined, SSH_CLIENT: undefined, SSH_TTY: undefined })) {
      const old = process.env[key];
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
      t.after(() => { if (old === undefined) delete process.env[key]; else process.env[key] = old; });
    }
    assert.equal(os.homedir(), home, 'Never touch the real home');
    t.mock.property(process, 'platform', 'darwin');
    t.mock.timers.enable({ apis: ['setInterval'] });
    const building = Promise.withResolvers(), calls = [];
    // Stands in for every system command. The build waits for the test.
    // mock.method would copy util.promisify.custom from the original and run real commands.
    const execFile = (file, args, _options, done) => {
      const name = basename(file);
      calls.push(name);
      if (name === 'pgrep') return done(Object.assign(Error('no match'), { code: 1 }));
      if (name !== 'make') return done(null, { stdout: '' });
      building.resolve(() => {
        if (outcome === 'failed') return done(Error('real reason'));
        const value = key => args.find(a => a.startsWith(`${key}=`)).slice(key.length + 1);
        const resources = join(value('OUT'), 'Bitter Computer.app/Contents/Resources');
        mkdirSync(resources, { recursive: true });
        writeFileSync(join(resources, 'bitter-pi-source'), value('SOURCE'));
        done(null, { stdout: '' });
      });
    };
    t.mock.property(childProcess, 'execFile', execFile);
    t.mock.method(os, 'release', () => '24.0.0');
    syncBuiltinESMExports();
    t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
    assert.equal((await import('node:child_process')).execFile, execFile, 'Never run real commands');

    const hooks = {}, shown = [];
    let command, stale = false;
    const active = () => { if (stale) throw Error('This extension ctx is stale'); };
    computer({ on(name, fn) { (hooks[name] ??= []).push(fn); }, registerTool() {}, getActiveTools: active,
      registerCommand(_name, definition) { command = definition; } });
    const ctx = { hasUI: true, mode: 'tui', sessionManager: { getSessionId: () => 'mac-build' }, get ui() {
      active();
      return { setStatus: (_key, text) => shown.push(text), notify: text => shown.push(text) };
    } };
    const emit = name => { for (const fn of hooks[name] ?? []) fn({}, ctx); };
    emit('session_start');
    const setup = command.handler('', ctx);
    const finish = await Promise.race([building.promise, setup]);
    assert.equal(typeof finish, 'function', `Setup ended before the build: ${shown}`);
    t.mock.timers.tick(500);
    assert.equal(shown.length, 2);

    if (close === 'disposal') { stale = true; cleanupSessionResources('mac-build'); } else emit(close);
    stale = close !== 'agent_end';
    t.mock.timers.tick(1500);
    assert.equal(shown.length, stale ? 2 : 5);
    finish();
    await setup;
    t.mock.timers.tick(1500);
    const installed = outcome === 'installed';
    assert.equal(existsSync(join(home, 'Applications/Bitter Computer.app')), installed);
    assert.equal(calls.includes('open'), installed);
    if (stale) assert.equal(shown.length, 2);
    else {
      assert.match(shown.at(-2), installed ? /installed in/ : /real reason/);
      assert.equal(shown.at(-1), undefined);
      emit('session_shutdown');
    }
  });
}
