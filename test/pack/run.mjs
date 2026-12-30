import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { copyFileSync, cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';

// A clean application outside the checkout: no inherited peers, loaders or TypeScript config.
const cwd = mkdtempSync(join(tmpdir(), 'bp-consumer-'));
try {
  const read = path => JSON.parse(readFileSync(path));
  const pkg = read('package.json');
  const archive = `bitter-pi-${pkg.version}.tgz`;
  const input = process.argv[2] ?? process.env.BITTER_PI_TARBALL;
  if (input) copyFileSync(input, join(cwd, archive));
  else execFileSync('npm', ['run', 'pack:release', '--', '--silent', '--pack-destination', cwd], { stdio: 'inherit' });
  const dependencies = { 'bitter-pi': `file:./${archive}` };
  for (const name of [...Object.keys(pkg.peerDependencies), '@types/node']) {
    dependencies[name] = read(`node_modules/${name}/package.json`).version;
  }
  // Seed the transitive resolutions already cached by npm ci. npm updates the lock for the tarball
  // and any different Pi version under test. No registry or package scripts during the install.
  const lock = read('package-lock.json');
  const manifest = { name: 'consumer', version: '1.0.0', type: 'module', dependencies };
  lock.packages[''] = manifest;
  writeFileSync(join(cwd, 'package.json'), JSON.stringify(manifest));
  writeFileSync(join(cwd, 'package-lock.json'), JSON.stringify(lock));
  const env = { PATH: process.env.PATH, HOME: cwd, PI_OFFLINE: '1', BITTER_PI_PACKED: '1',
    npm_config_cache: execFileSync('npm', ['config', 'get', 'cache'], { encoding: 'utf8' }).trim() };
  const run = (command, ...args) => execFileSync(command, args, { cwd, env, stdio: 'inherit' });
  run('npm', 'install', '--ignore-scripts', '--offline', '--no-fund', '--no-audit');
  const root = join(cwd, 'node_modules/bitter-pi');
  assert.ok(!existsSync(join(root, 'node_modules')), 'Pi must come from the host');
  for (const path of ['bin/bitter-pi.mjs', 'src/browser/bitter-browser', 'src/browser/extension/manifest.json',
    'src/browser/reference/chrome.d.ts', 'src/computer/reference/protocol.md', 'src/archive/worker.mjs',
    'computer/kde/AppDir/AppRun', 'computer/macos/Sources/App/main.swift']) {
    assert.deepEqual(readFileSync(join(root, path)), readFileSync(path), path);
  }
  const installed = read(join(root, 'package.json'));
  assert.equal(installed.version, pkg.version);
  assert.equal(installed.name, pkg.name);
  assert.ok(!installed.private && !installed.scripts && !installed.devDependencies);
  assert.deepEqual(installed.pi, pkg.pi);
  assert.deepEqual(Object.keys(installed.exports).sort(), pkg.pi.extensions.map(entry => `./${basename(entry, '.ts')}`).sort());
  run(join(cwd, 'node_modules/.bin/bitter-pi'), '--help');
  execFileSync('node', ['--test', '--test-concurrency=1', 'test/reload/update.test.mjs', 'test/suite/packed.test.mjs'], {
    env: { ...env, BITTER_PI_TARBALL: join(cwd, archive) }, stdio: 'inherit',
  });
  cpSync('test/pack/consumer.mts', join(cwd, 'consumer.mts'));
  const examples = [...readFileSync('docs/sdk.md', 'utf8').matchAll(/^```ts\n([\s\S]*?)^```/gm)];
  assert.ok(examples.length, 'Expected TypeScript examples in docs/sdk.md');
  const files = examples.map(([, code], i) => {
    const file = `example-${i}.mts`;
    writeFileSync(join(cwd, file), code);
    return file;
  });
  run('node', resolve('node_modules/typescript/bin/tsc'), '--strict', '--module', 'NodeNext', '--target', 'ES2024', 'consumer.mts', ...files);
  run('node', '--no-experimental-strip-types', 'consumer.mjs');
  for (const path of ['test/sdk', 'test/shared/listing.mjs', 'test/computer/devices.mjs',
    'test/computer/scoped.test.mjs', 'test/archive/scoped.test.mjs']) {
    cpSync(path, join(cwd, path), { recursive: true });
  }
  run('node', '--no-experimental-strip-types', '--test', '--test-concurrency=2', 'test/*/*.test.mjs');
} finally {
  rmSync(cwd, { force: true, recursive: true });
}
