import assert from 'node:assert/strict';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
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
  const own = join(app, 'Contents/MacOS/BitterComputer');
  const fake = { calls: [], running: undefined, fail: undefined, during: undefined };
  function bundle(path, source) {
    mkdirSync(join(path, 'Contents/Resources'), { recursive: true });
    if (source !== undefined) writeFileSync(join(path, 'Contents/Resources/source'), source);
  }
  async function run(file, args) {
    const name = basename(file);
    fake.calls.push(name);
    if (fake.fail === name) throw Object.assign(Error(`${name} failed`), { code: 2, stdout: 'error: real reason' });
    if (name === 'pgrep') {
      if (!fake.running) throw Object.assign(Error('no match'), { code: 1 });
      return '42';
    }
    if (name === 'ps') return fake.running;
    if (name === 'open') { assert.deepEqual(args, [app]); fake.running ??= own; }
    if (name === 'make') {
      const value = key => args.find(a => a.startsWith(`${key}=`)).slice(key.length + 1);
      bundle(join(value('OUT'), 'Bitter Computer.app'), value('SOURCE'));
      fake.during?.();
    }
    if (name === 'ditto') cpSync(args[0], args[1], { recursive: true });
    assert(['open', 'make', 'ditto', 'codesign', 'xcode-select'].includes(name), `Unexpected command: ${file}`);
    return '';
  }
  function setup(action) {
    fake.calls = [];
    return macSetup(action, run);
  }
  const state = join(home, 'Library/Application Support/bitter-computer');
  function grant() {
    mkdirSync(state, { recursive: true });
    writeFileSync(join(state, 'grant'), '{}');
  }
  const source = () => readFileSync(join(app, 'Contents/Resources/source'), 'utf8');
  return { home, app, own, state, fake, bundle, setup, grant, source };
}

test('install, reopen without a rebuild and uninstall', async t => {
  const { home, app, own, state, fake, setup, grant, source } = mac(t);
  assert.match(await setup('status'), /isn’t installed.*\nNot running\.\nDesktop access is off\./);
  assert.match(await setup('open'), /installed and open/);
  assert.match(source(), /^[0-9a-f]{64}$/);
  assert(fake.calls.indexOf('codesign') < fake.calls.indexOf('open'));
  assert.deepEqual(readdirSync(join(home, 'Applications')), ['Bitter Computer.app']);

  grant();
  await setup('open');
  assert(!fake.calls.includes('make'));
  assert.equal(await setup('status'), `Bitter Computer is installed: ${app}\nRunning: ${own}\nDesktop access is paused. Its grant is saved.`);

  await assert.rejects(setup('uninstall'), /turn Desktop access off and quit/);
  fake.running = undefined;
  await assert.rejects(setup('uninstall'), /turn Desktop access off and quit/);
  assert(existsSync(app) && existsSync(join(state, 'grant')));
  rmSync(join(state, 'grant'));
  assert.match(await setup('uninstall'), /uninstalled/);
  assert(!existsSync(app) && !existsSync(state));
  assert.equal(await setup('uninstall'), 'Bitter Computer isn’t installed.');
});

test('update only after the old app is off and closed', async t => {
  const { app, own, state, fake, bundle, setup, grant, source } = mac(t);
  bundle(app, 'old');
  assert.match(await setup('status'), /update is ready/);
  for (const [running, saved] of [[own, true], [own, false], [undefined, true]]) {
    rmSync(state, { recursive: true, force: true });
    fake.running = running;
    if (saved) grant();
    assert.match(await setup('open'), /update is waiting/);
    assert(fake.calls.includes('open') && !fake.calls.includes('make'));
    assert.equal(existsSync(join(state, 'grant')), saved);
  }

  rmSync(state, { recursive: true });
  fake.running = undefined;
  fake.during = () => { fake.running = own; };
  assert.match(await setup('open'), /update is waiting/, 'Opened during the build');
  assert.equal(source(), 'old');

  fake.running = fake.during = undefined;
  assert.match(await setup('open'), /updated and open.*remove that entry first/);
  assert.notEqual(source(), 'old');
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

test('copies from elsewhere are left alone', async t => {
  const { home, app, fake, bundle, setup } = mac(t);
  fake.running = '/Applications/Bitter Computer.app/Contents/MacOS/BitterComputer';
  await assert.rejects(setup('open'), /Another copy/);
  assert.match(await setup('status'), /Running: \/Applications/);
  fake.running = undefined;

  // No marker, an empty marker from `make app`, and a link.
  const target = join(home, 'elsewhere');
  bundle(target, 'old');
  for (const place of [() => bundle(app), () => bundle(app, ''), () => symlinkSync(target, app)]) {
    rmSync(app, { recursive: true, force: true });
    place();
    for (const action of ['open', 'uninstall']) await assert.rejects(setup(action), /wasn’t installed by Bitter Pi/);
    assert(existsSync(app));
  }
  assert(existsSync(target));
});
