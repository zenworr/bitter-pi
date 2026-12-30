// Builds, installs, updates and removes the real app with Apple's tools. Run by `make -C computer/macos setup`.
// The home and package are temporary, with spaces in their paths. Only --smoke opens the app.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = fileURLToPath(new URL('../../', import.meta.url));
const temp = realpathSync(mkdtempSync(join(tmpdir(), 'bitter setup ')));
const pack = join(temp, 'package');
try {
  process.env.HOME = join(temp, 'home');
  mkdirSync(process.env.HOME);
  const archive = process.env.BITTER_PI_TARBALL || join(temp, execFileSync('npm',
    ['run', '--silent', '--offline', 'pack:release', '--', '--silent', '--pack-destination', temp],
    { cwd: root, encoding: 'utf8' }).trim());
  execFileSync('tar', ['-xzf', archive, '-C', temp]);
  execFileSync('chmod', ['-R', 'a-w', pack]);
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

  const main = join(pack, 'computer/macos/Sources/App/main.swift');
  chmodSync(main, 0o644);
  appendFileSync(main, '// Changed\n');
  chmodSync(main, 0o444);
  assert.match(await macSetup('open', run), /updated/);
  await system('/usr/bin/make', ['-C', join(root, 'computer/macos'), 'verify', `APP=${app}`]);
  assert.notEqual(statSync(app).ino, ino);
  assert.equal(opened, 3);
  assert.deepEqual(readdirSync(join(process.env.HOME, 'Applications')), ['Bitter Computer.app']);

  if (process.argv.includes('--smoke')) {
    execFileSync('/bin/sh', [join(root, 'computer/macos/smoke.sh'), app], { stdio: 'inherit' });
  }
  console.log(await macSetup('uninstall', run));
  assert(!existsSync(app));
} finally {
  if (existsSync(pack)) execFileSync('chmod', ['-R', 'u+w', pack]);
  rmSync(temp, { recursive: true, force: true });
}
