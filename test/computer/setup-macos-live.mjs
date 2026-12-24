// Builds, installs, updates and removes the real app with Apple's tools. Run by `make -C computer/macos setup`.
// The home and package are temporary, with spaces in their paths. The app is never opened.
import assert from 'node:assert/strict';
import { appendFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = fileURLToPath(new URL('../../', import.meta.url));
const temp = realpathSync(mkdtempSync(join(tmpdir(), 'bitter setup ')));
try {
  const pack = join(temp, 'package');
  for (const path of ['package.json', 'LICENSE', 'src', 'computer/macos']) cpSync(join(root, path), join(pack, path), { recursive: true });
  process.env.HOME = join(temp, 'home');
  process.env.TMPDIR = join(temp, 'tmp');
  mkdirSync(process.env.HOME);
  mkdirSync(process.env.TMPDIR);
  const { macSetup, system } = await import(pathToFileURL(join(pack, 'src/computer/setup-macos.mjs')).href);
  const app = join(process.env.HOME, 'Applications/Bitter Computer.app');
  let opened = 0;
  async function run(file, args) {
    if (file === '/usr/bin/open') { assert.deepEqual(args, [app]); opened++; return ''; }
    // Ignore a copy running on this account.
    if (file === '/usr/bin/pgrep') throw Object.assign(Error('No match'), { code: 1 });
    return system(file, args);
  }

  console.log(await macSetup('open', run));
  await system('/usr/bin/codesign', ['--verify', '--strict', app]);
  const { ino } = statSync(app);
  console.log(await macSetup('open', run));
  assert.equal(statSync(app).ino, ino, 'An unchanged helper must not be rebuilt');

  appendFileSync(join(pack, 'computer/macos/Sources/App/main.swift'), '// Changed\n');
  console.log(await macSetup('status', run));
  assert.match(await macSetup('open', run), /updated/);
  await system('/usr/bin/codesign', ['--verify', '--strict', app]);
  assert.notEqual(statSync(app).ino, ino);
  assert.equal(opened, 3);
  assert.deepEqual(readdirSync(process.env.TMPDIR), []);

  console.log(await macSetup('uninstall', run));
  assert(!existsSync(app));
} finally {
  rmSync(temp, { recursive: true, force: true });
}
