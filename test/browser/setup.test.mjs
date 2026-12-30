import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import {
  chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';

const source = resolve(import.meta.dirname, '../../src/browser');
const registration = 'NativeMessagingHosts/org.bitter_browser.host.json';
const json = path => JSON.parse(readFileSync(path, 'utf8'));
const files = root => readdirSync(root, { recursive: true }).sort();

// Every run gets its own home. Setup reads the platform and environment when called.
function sandbox(t, platform = process.platform) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'bitter setup ')));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const base = join(home, platform === 'darwin' ? 'Library/Application Support' : '.config');
  const install = join(home, '.local/share/bitter-browser');
  const program = `
    Object.defineProperty(process, 'platform', { value: ${JSON.stringify(platform)} });
    const { run } = await import(process.env.SETUP_MODULE ?? ${JSON.stringify(join(source, 'setup.mjs'))});
    try { console.log(JSON.stringify({ text: await run(process.argv.slice(1)) })); }
    catch (e) { console.log(JSON.stringify({ error: e.message })); }`;
  return {
    home, base, install,
    helper: join(install, 'bitter-browser'),
    extension: join(install, 'extension'),
    profile(name) {
      const root = join(base, name);
      mkdirSync(root, { recursive: true });
      writeFileSync(join(root, 'Local State'), '{}');
      return root;
    },
    async setup(args = [], env = {}) {
      const { stdout, stderr } = await promisify(execFile)(
        process.execPath, ['--input-type=module', '-e', program, '--', ...args],
        { cwd: home, env: { HOME: home, PATH: '/usr/bin:/bin', ...env } },
      );
      assert.equal(stderr, '');
      return JSON.parse(stdout); // Any other output from setup breaks this.
    },
  };
}

function registered(root, s) {
  const manifest = json(join(root, registration));
  assert.equal(manifest.path, s.helper);
  assert.match(manifest.allowed_origins[0], /^chrome-extension:\/\/[a-p]{32}\/$/);
  return manifest;
}

for (const [platform, browsers] of [
  ['linux', ['google-chrome', 'chromium', 'BraveSoftware/Brave-Browser', 'microsoft-edge']],
  ['darwin', ['Google/Chrome', 'Chromium', 'Microsoft Edge']],
]) {
  test(`${platform}: registers every browser that has been used`, async t => {
    const s = sandbox(t, platform);
    const roots = browsers.map(name => s.profile(name));
    const { text, error } = await s.setup();
    assert.equal(error, undefined);
    for (const root of roots) registered(root, s);
    assert.deepEqual(files(s.extension), files(join(source, 'extension')));
    assert.deepEqual(readFileSync(s.helper), readFileSync(join(source, 'bitter-browser')));
    assert.ok(statSync(s.helper).mode & 0o100, 'The browser must be able to execute the helper');
    assert.ok(text.includes(s.extension), 'The Load unpacked path is shown');
    assert.match(text, /Load unpacked.*Reload/s);
    assert.match(text, /turn on Browser access/);
  });
}

test('macOS: Brave uses Chrome’s registration directory without Chrome installed', async t => {
  const s = sandbox(t, 'darwin');
  const brave = s.profile('BraveSoftware/Brave-Browser');
  assert.match((await s.setup()).text, /Brave/);
  registered(join(s.base, 'Google/Chrome'), s);
  assert.ok(!existsSync(join(brave, registration)));
});

test('Linux: honours XDG_CONFIG_HOME', async t => {
  const s = sandbox(t, 'linux');
  const config = join(s.home, 'other config'), root = join(config, 'chromium');
  mkdirSync(root, { recursive: true });
  writeFileSync(join(root, 'Local State'), '{}');
  assert.match((await s.setup([], { XDG_CONFIG_HOME: config })).text, /Chromium/);
  registered(root, s);
});

test('SSH points to the desktop without changing a local profile unless explicitly selected', async t => {
  const s = sandbox(t, 'linux'), root = s.profile('chromium');
  const ssh = { SSH_CONNECTION: 'ssh' };
  const before = files(s.home);
  assert.match((await s.setup([], ssh)).text, /Browser access is on.*immediately.*node bin\/bitter-pi\.mjs connect HOST browser/s);
  assert.deepEqual(files(s.home), before);
  await s.setup(['--dir', root], ssh);
  registered(root, s);
});

test('without a used browser, writes nothing and points to --dir', async t => {
  const s = sandbox(t);
  // Other apps leave registration directories behind for browsers that aren't installed.
  mkdirSync(join(s.base, 'Chromium/NativeMessagingHosts'), { recursive: true });
  mkdirSync(join(s.base, 'chromium/NativeMessagingHosts'), { recursive: true });
  const before = files(s.home);
  assert.match((await s.setup()).error, /--dir PATH/);
  assert.deepEqual(files(s.home), before);
});

test('--dir replaces discovery and accepts spaces, ~ and relative paths', async t => {
  const s = sandbox(t);
  const found = s.profile(process.platform === 'darwin' ? 'Google/Chrome' : 'google-chrome');
  for (const [name, arg] of [
    ['absolute dir', join(s.home, 'absolute dir')], ['home dir', '~/home dir'], ['relative dir', 'relative dir'],
  ]) {
    mkdirSync(join(s.home, name));
    assert.equal((await s.setup(['--dir', arg])).error, undefined);
    registered(join(s.home, name), s);
  }
  assert.ok(!existsSync(join(found, registration)));
});

test('--dir reports a missing directory and writes nothing', async t => {
  const s = sandbox(t);
  const missing = join(s.home, 'missing');
  assert.ok((await s.setup(['--dir', missing])).error.includes(missing));
  assert.deepEqual(files(s.home), []);
});

test('--dir points from a profile to its browser data directory and writes nothing', async t => {
  const s = sandbox(t), root = s.profile('custom browser'), profile = join(root, 'Profile 1');
  mkdirSync(profile);
  writeFileSync(join(profile, 'Preferences'), '{}');
  const before = files(s.home);
  const { error } = await s.setup(['--dir', profile]);
  assert.ok(error.includes(profile) && error.endsWith('\n' + root));
  assert.deepEqual(files(s.home), before);
  assert.equal((await s.setup(['--dir', root])).error, undefined);
  registered(root, s);

  // Its own Local State identifies a nested data directory, not a profile.
  writeFileSync(join(profile, 'Local State'), '{}');
  assert.equal((await s.setup(['--dir', profile])).error, undefined);
  registered(profile, s);
});

test('--help and invalid arguments write nothing', async t => {
  const s = sandbox(t);
  s.profile('google-chrome');
  s.profile('Google/Chrome');
  const before = files(s.home);
  assert.match((await s.setup(['--help'])).text, /--dir PATH/);
  for (const args of [['--dir'], ['--dir', ''], ['--dir', 'a', 'b'], ['--other'], ['path']]) {
    assert.match((await s.setup(args)).error, /^Usage:/);
  }
  assert.deepEqual(files(s.home), before);
});

test('running again updates the files and keeps the extension ID', async t => {
  const s = sandbox(t);
  const root = join(s.home, 'profile');
  mkdirSync(root);
  await s.setup(['--dir', root]);
  const first = registered(root, s);
  const manifest = join(s.extension, 'manifest.json');
  writeFileSync(manifest, JSON.stringify({ name: 'Bitter Browser' }));
  writeFileSync(s.helper, 'old');
  const { text } = await s.setup(['--dir', root]);
  assert.match(text, /Reload.*access was on.*can resume/s);
  assert.ok(text.includes(s.extension));
  assert.deepEqual(json(manifest), json(join(source, 'extension/manifest.json')));
  assert.deepEqual(readFileSync(s.helper), readFileSync(join(source, 'bitter-browser')));
  assert.deepEqual(registered(root, s), first);
});

test('a read-only distribution installs, repeats and updates without changing the source or extension ID', async t => {
  const s = sandbox(t, 'linux'), root = s.profile('chromium');
  const copy = join(s.home, 'distribution');
  for (const file of ['setup.mjs', 'bitter-browser', 'extension']) {
    cpSync(join(source, file), join(copy, file), { recursive: true });
  }
  const dirs = [copy], assets = [];
  for (const file of files(copy)) {
    const path = join(copy, file);
    if (statSync(path).isDirectory()) dirs.push(path);
    else assets.push(file);
  }
  try {
    for (const path of dirs) chmodSync(path, 0o555);
    for (const file of assets) chmodSync(join(copy, file), 0o444);
    const env = { SETUP_MODULE: join(copy, 'setup.mjs') };
    assert.equal((await s.setup([], env)).error, undefined);
    const first = registered(root, s);
    const unrelated = join(s.extension, 'unrelated');
    mkdirSync(unrelated, { mode: 0o555 });
    for (const path of [s.extension, join(s.extension, 'icons')]) {
      assert.ok(statSync(path).mode & 0o200);
      chmodSync(path, 0o555); // Existing installations made by an older setup.
    }
    assert.equal((await s.setup([], env)).error, undefined);
    for (const path of dirs) assert.equal(statSync(path).mode & 0o777, 0o555);
    for (const file of assets) {
      assert.equal(statSync(join(copy, file)).mode & 0o777, 0o444);
      if (file !== 'setup.mjs') assert.deepEqual(readFileSync(join(s.install, file)), readFileSync(join(source, file)));
    }
    assert.ok(statSync(s.helper).mode & 0o100);
    assert.deepEqual(registered(root, s), first);
    const asset = join(s.extension, 'switch.js');
    rmSync(asset);
    writeFileSync(asset, 'old');
    assert.equal((await s.setup()).error, undefined);
    assert.deepEqual(readFileSync(asset), readFileSync(join(source, 'extension/switch.js')));
    assert.equal(statSync(unrelated).mode & 0o200, 0);
    assert.deepEqual(registered(root, s), first);
  } finally {
    for (const path of dirs) chmodSync(path, 0o755);
    for (const path of [s.extension, join(s.extension, 'icons')]) if (existsSync(path)) chmodSync(path, 0o755);
  }
});

test('keeps another helper’s registration, sets up the other browsers', async t => {
  const s = sandbox(t, 'linux');
  const taken = s.profile('google-chrome'), free = s.profile('chromium');
  const other = join(s.home, 'elsewhere/bitter-browser');
  mkdirSync(dirname(other));
  cpSync(join(source, 'bitter-browser'), other);
  await promisify(execFile)('/usr/bin/python3', [other, 'register', taken]);
  const before = readFileSync(join(taken, registration), 'utf8');

  const only = await s.setup(['--dir', taken]);
  assert.ok(only.error.includes(other));
  assert.ok(!existsSync(s.install));

  const { text } = await s.setup();
  assert.ok(text.includes(other));
  registered(free, s);
  assert.equal(readFileSync(join(taken, registration), 'utf8'), before);

  // Once that copy is gone, its registration is stale and can be replaced.
  rmSync(other);
  await s.setup();
  registered(taken, s);
});

test('never replaces a registration it can’t identify', async t => {
  const s = sandbox(t);
  const root = join(s.home, 'profile'), target = join(root, registration);
  mkdirSync(dirname(target), { recursive: true });
  for (const contents of ['not json', 'null', '{"path":"/nonexistent/other-host"}']) {
    writeFileSync(target, contents);
    assert.match((await s.setup(['--dir', root])).error, /Registration already exists/);
    assert.equal(readFileSync(target, 'utf8'), contents);
  }
});

test('setup leaves unrelated files and linked destinations alone', async t => {
  const s = sandbox(t, 'linux');
  s.profile('chromium');
  mkdirSync(s.install, { recursive: true });
  writeFileSync(s.helper, 'unrelated');
  assert.ok((await s.setup()).error.includes(s.install));
  assert.equal(readFileSync(s.helper, 'utf8'), 'unrelated');
  rmSync(s.helper);
  await s.setup();
  const file = join(s.extension, 'switch.js'), other = join(s.home, 'other');
  rmSync(file);
  writeFileSync(other, 'unrelated');
  symlinkSync(other, file);
  assert.ok((await s.setup()).error.includes(file));
  assert.equal(readFileSync(other, 'utf8'), 'unrelated');
});
