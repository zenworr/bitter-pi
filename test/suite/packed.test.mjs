import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import pkg from '../../package.json' with { type: 'json' };

// A development checkout can hide undeclared imports, broken extension filters and missing files.
test('the bundled Pi CLI loads the packed suite without a build or node_modules', { timeout: 60000 }, t => {
  const root = resolve(import.meta.dirname, '../..');
  const cwd = mkdtempSync(join(tmpdir(), 'bitter-pack-'));
  t.after(() => rmSync(cwd, { force: true, recursive: true }));
  const tarball = execFileSync('npm', ['pack', '--silent', '--ignore-scripts', '--pack-destination', cwd],
    { cwd: root, encoding: 'utf8' }).trim();
  execFileSync('tar', ['xzf', tarball], { cwd });
  const source = join(cwd, 'package');
  assert.deepEqual(pkg.dependencies ?? {}, {});
  assert(!existsSync(join(source, 'node_modules')));
  assert(existsSync(join(source, 'src/archive/export.mjs')));
  const cli = join(root, 'node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js');
  const probe = join(cwd, 'probe.ts');
  writeFileSync(probe, `import {writeFileSync} from 'node:fs';
    export default pi => pi.on('session_start', () => {
      writeFileSync('loaded.json', JSON.stringify(pi.getAllTools().map(t => [t.name,t.exposure])));
    });`);
  const tools = ['Agent', 'get_subagent_result', 'stop_subagent', 'steer_subagent', 'subagent_history_file',
    'background_run', 'background_watch', 'background_list', 'background_read', 'background_cancel',
    'history_file', 'global_history_file', 'store_keys', 'session_info', 'session_compact'];
  for (const [extensions, expected] of [
    [undefined, tools],
    [['extensions/history.ts'], ['history_file']],
    [['extensions/session.ts'], ['session_info', 'session_compact']],
  ]) {
    writeFileSync(join(cwd, 'settings.json'), JSON.stringify({ packages: [{ source, extensions }], defaultTools: ['+codemode'] }));
    const result = join(cwd, 'loaded.json');
    rmSync(result, { force: true });
    execFileSync(process.execPath, [cli, '--offline', '--mode', 'rpc', '--no-session', '-e', probe], {
      cwd, input: '', timeout: 25000,
      env: { HOME: cwd, PATH: process.env.PATH, PI_CODING_AGENT_DIR: cwd, PI_OFFLINE: '1' },
    });
    const loaded = new Map(JSON.parse(readFileSync(result)));
    assert.deepEqual(tools.filter(k => loaded.has(k)), expected);
    if (expected.includes('session_info')) {
      assert.equal(loaded.get('session_info'), 'direct');
      assert.equal(loaded.get('session_compact'), 'model-only');
    }
    assert(!loaded.has('SubagentWorkflow'));
    if (!extensions) assert.equal(loaded.get('store_keys'), 'codemode');
  }
});
