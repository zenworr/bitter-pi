import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { test } from 'node:test';
import { macSetup } from '../../src/computer/setup-macos.mjs';

/** A temporary home and stand-ins for the system commands. No real command runs. */
function mac(t) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'bp mac ')));
  const old = process.env.HOME;
  process.env.HOME = home;
  t.after(() => {
    if (old === undefined) delete process.env.HOME; else process.env.HOME = old;
    rmSync(home, { recursive: true, force: true });
  });
  const app = join(home, 'Applications/Bitter Computer.app');
  const fake = { calls: [], progress: [], running: false, fail: undefined, during: undefined };
  function bundle(path, source) {
    mkdirSync(join(path, 'Contents/Resources'), { recursive: true });
    if (source !== undefined) writeFileSync(join(path, 'Contents/Resources/bitter-pi-source'), source);
  }
  async function run(file, args) {
    const name = basename(file);
    fake.calls.push(name);
    fake.wait?.(name);
    if (fake.fail === name) throw Object.assign(Error(`${name} failed`), { code: 2, stdout: 'error: real reason' });
    if (name === 'pgrep') {
      if (!fake.running) throw Object.assign(Error('no match'), { code: 1 });
      return '42\n43';
    }
    if (name === 'open') { assert.deepEqual(args, [app]); fake.running = true; }
    if (name === 'make') {
      const value = key => args.find(a => a.startsWith(`${key}=`)).slice(key.length + 1);
      bundle(join(value('OUT'), 'Bitter Computer.app'), value('SOURCE'));
      fake.during?.();
    }
    assert(['open', 'make', 'codesign', 'xcode-select'].includes(name), `Unexpected command: ${file}`);
    return '';
  }
  function setup(action) {
    fake.calls = [];
    return macSetup(action, run, message => fake.progress.push(message));
  }
  const state = join(home, 'Library/Application Support/bitter-computer');
  function grant() {
    mkdirSync(state, { recursive: true });
    writeFileSync(join(state, 'grant'), '{"until":1}');
  }
  const source = () => readFileSync(join(app, 'Contents/Resources/bitter-pi-source'), 'utf8');
  return { home, app, state, fake, bundle, setup, run, grant, source };
}

test('install, reopen without a rebuild and uninstall', async t => {
  const { home, app, state, fake, setup, grant, source } = mac(t);
  assert.match(await setup('open'), /installed in \d+s\. Asked macOS to open/);
  assert.match(source(), /^[0-9a-f]{64}$/);
  assert(fake.calls.indexOf('codesign') < fake.calls.indexOf('open'));
  assert.deepEqual(readdirSync(join(home, 'Applications')), ['Bitter Computer.app']);

  grant();
  assert.equal(await setup('open'), 'Asked macOS to open Bitter Computer.\nCheck Desktop access in the app to see whether sharing is on.');
  assert(!fake.calls.includes('make'));
  assert.deepEqual(fake.progress.map(line => line.split('…')[0]), ['⠋ Building Bitter Computer', 'Installing Bitter Computer', 'Opening Bitter Computer']);

  await assert.rejects(setup('uninstall'), /Choose Quit in Bitter Computer/);
  assert(existsSync(app) && existsSync(join(state, 'grant')));
  fake.running = false;
  assert.match(await setup('uninstall'), /Removed Bitter Computer and cleared saved desktop access/);
  assert(!existsSync(app) && existsSync(state) && !existsSync(join(state, 'grant')));
  assert.equal(await setup('uninstall'), 'Bitter Pi couldn’t find its copy of Bitter Computer. Saved access hasn’t changed.');
});

test('a saved grant without a running app does not block install or update', async t => {
  const { app, state, fake, bundle, setup, grant, source } = mac(t);
  bundle(app, 'old');
  grant();
  fake.running = true;
  const deferred = 'Bitter Computer is running.\nTo update it, choose Quit in the app and run this command again.';
  assert.equal(await setup('open'), deferred);
  assert(fake.calls.includes('open') && !fake.calls.includes('make'));
  assert(existsSync(join(state, 'grant')));

  fake.running = false;
  fake.during = () => { fake.running = true; };
  assert.equal(await setup('open'), deferred, 'Opened during the build');
  assert(!fake.calls.includes('open'));
  assert.equal(source(), 'old');

  fake.running = false;
  fake.during = undefined;
  assert.match(await setup('open'), /updated in \d+s\. Asked macOS to open.*Remove old Bitter Computer entries before approving the new app.*read app text, click and type.*take effect immediately/s);
  assert.notEqual(source(), 'old');
  fake.running = false;
  rmSync(app, { recursive: true });
  assert.match(await setup('uninstall'), /Bitter Pi couldn’t find its copy of Bitter Computer/);
  assert(existsSync(join(state, 'grant')));
  assert.match(await setup('open'), /installed in \d+s\. Asked macOS to open/);
});

test('a failed build or signature check leaves the old app alone', async t => {
  const { home, app, fake, bundle, setup, source } = mac(t);
  bundle(app, 'old');
  for (const [step, message] of [['make', /real reason/], ['codesign', /codesign failed/], ['xcode-select', /xcode-select --install/]]) {
    fake.fail = step;
    await assert.rejects(setup('open'), message);
    assert.equal(source(), 'old');
    assert(!fake.calls.includes('open'));
    assert.deepEqual(readdirSync(join(home, 'Applications')), ['Bitter Computer.app']);
  }
});

test('a different app put in place during the build is not replaced', async t => {
  const { app, fake, bundle, setup } = mac(t);
  bundle(app, 'old');
  fake.during = () => { rmSync(app, { recursive: true }); bundle(app); };
  await assert.rejects(setup('open'), /Bitter Pi can’t verify that it installed/);
  assert(existsSync(app));
});

test('copies from elsewhere are left alone', async t => {
  const { home, app, fake, bundle, setup } = mac(t);
  fake.running = true;
  await assert.rejects(setup('open'), /Another copy/);
  fake.running = false;

  // No marker, an empty marker from `make app`, and a link.
  const target = join(home, 'elsewhere');
  bundle(target, 'old');
  for (const place of [() => bundle(app), () => bundle(app, ''), () => symlinkSync(target, app)]) {
    rmSync(app, { recursive: true, force: true });
    place();
    for (const action of ['open', 'uninstall']) await assert.rejects(setup(action), /Bitter Pi can’t verify that it installed/);
    assert(existsSync(app));
  }
  assert(existsSync(target));
});

test('build status advances while waiting and stops on success or error', async t => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const { fake, setup } = mac(t);
  fake.wait = name => { if (name === 'make') t.mock.timers.tick(1000); };
  fake.fail = 'make';
  await assert.rejects(setup('open'), /real reason/);
  t.mock.timers.tick(1500);
  assert.equal(fake.progress.length, 3);
  fake.progress.length = 0;
  fake.fail = undefined;
  await setup('open');
  t.mock.timers.tick(1500);
  assert.equal(fake.progress.length, 5);
  assert.match(fake.progress[1], /^⠙ Building Bitter Computer… /);
  assert.match(fake.progress.at(-1), /Opening/);
});

test('a broken progress display stops, and the build still reports its own result', async t => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const { fake, run, source } = mac(t);
  fake.wait = name => { if (name === 'make') t.mock.timers.tick(2000); };
  let shown;
  const progress = () => { if (++shown > 1) throw Error('display failed'); };
  shown = 0;
  fake.fail = 'make';
  await assert.rejects(macSetup('open', run, progress), /real reason/);
  assert.equal(shown, 2);
  shown = 0;
  fake.fail = undefined;
  assert.match(await macSetup('open', run, progress), /installed in/);
  assert.equal(shown, 2);
  assert(source());
});

test('narrow CLI keeps elapsed time through slow stages and clears on launch failure', async t => {
  const { fake, run, home } = mac(t);
  const writes = [];
  t.mock.getter(process, 'stderr', () => ({ isTTY: true, columns: 24, write: line => writes.push(line) }));
  t.mock.timers.enable({ apis: ['setInterval'] });
  let now = 0;
  t.mock.method(performance, 'now', () => now);
  fake.wait = name => {
    if (!['make', 'codesign', 'open'].includes(name)) return;
    now += name === 'make' ? 61000 : 1000;
    t.mock.timers.tick(500);
  };
  fake.fail = 'open';
  await assert.rejects(macSetup('open', run), /open failed/);
  t.mock.timers.tick(1500);
  assert.deepEqual(writes, [
    '⠋ Building… 0s', '⠙ Building… 1m 1s', 'Installing… 1m 1s', 'Installing… 1m 2s',
    'Opening… 1m 2s', 'Opening… 1m 3s', '',
  ].map(line => `\r\x1b[2K${line}`));
  assert.deepEqual(readdirSync(join(home, 'Applications')), ['Bitter Computer.app']);
});
