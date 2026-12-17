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
  const tools = ['agent', 'agent_result', 'agent_stop', 'agent_steer', 'agent_history',
    'job_run', 'job_watch', 'job_list', 'job_read', 'job_cancel',
    'history', 'archive', 'store_keys', 'session', 'compact'];
  for (const [extensions, expected] of [
    [undefined, tools],
    [['extensions/history.ts'], ['history']],
    [['extensions/session.ts'], ['session', 'compact']],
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
    if (expected.includes('session')) {
      assert.equal(loaded.get('session'), 'direct');
      assert.equal(loaded.get('compact'), 'model-only');
    }
    assert(!loaded.has('SubagentWorkflow'));
    if (!extensions) assert.equal(loaded.get('store_keys'), 'codemode');
  }

  // Check both README columns against the prompts the packaged CLI actually sends.
  writeFileSync(probe, `import { fauxProvider, fauxAssistantMessage, getCurrentSystemPrompt } from '@earendil-works/pi-ai';
    export default pi => {
      const faux = fauxProvider();
      faux.setResponses([({ messages }) => fauxAssistantMessage(getCurrentSystemPrompt(messages))]);
      pi.registerProvider(faux.provider);
    };`);
  const prompts = [['-extensions/system.ts'], undefined].map(extensions => {
    writeFileSync(join(cwd, 'settings.json'), JSON.stringify({ packages: [{ source, extensions }], defaultTools: ['+codemode'] }));
    return execFileSync(process.execPath, [cli, '--offline', '--no-session', '-nc', '-e', probe,
      '--provider', 'faux', '--model', 'faux-1', '--api-key', 'offline-test-only', '-p', 'probe'], {
      cwd, input: '', encoding: 'utf8', timeout: 25000,
      env: { HOME: cwd, PATH: process.env.PATH, PI_CODING_AGENT_DIR: cwd, PI_OFFLINE: '1' },
    });
  });
  const section = readFileSync(join(root, 'README.md'), 'utf8').split('## System\n')[1].split('\n## ')[0];
  const rows = section.split('\n').filter(line => line.startsWith('| ')).slice(2);
  assert(rows.length > 0);
  for (const row of rows) {
    const cells = row.split('|').slice(1, -1);
    assert.equal(cells.length, prompts.length);
    cells.forEach((cell, i) => {
      for (const quote of cell.trim().replaceAll('`', '').split('<br><br>')) {
        if (quote !== '—') assert(prompts[i].includes(quote), quote);
      }
    });
  }
});
