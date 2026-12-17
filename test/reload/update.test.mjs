import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { globSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { pathToFileURL } from 'node:url';

const root = resolve(import.meta.dirname, '../..');
const cli = join(root, 'node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js');
const repo = 'github.com/fixture/reload';
const empty = 'No activity on this branch';

// Only helpers change. Neither the entry point nor its re-export target gets a cache buster.
function revisions() {
  const files = globSync(['extensions/*.*', 'src/**/*.*', 'package.json', 'package-lock.json'], { cwd: root });
  const initial = new Map(files.map(file => [file, readFileSync(join(root, file), 'utf8')]));
  const changes = new Map();
  function patch(name, before, after) {
    const file = join('src/jobs', name + '.cjs');
    assert.ok(initial.get(file)?.includes(before), `missing fixture anchor in ${name}`);
    changes.set(file, initial.get(file).replace(before, after));
  }
  patch('status', 'bitter-pi:jobs:status', 'bitter-pi:jobs:status-updated');
  patch('inspect', empty, 'updated inspector');
  patch('../shared/display', "'escape', 'Esc'", "'escape', 'Escape'");
  return { initial, changes };
}

async function command(pi, message) {
  pi.send({ type: 'prompt', id: message, message });
  const notices = [];
  for (;;) {
    const event = await pi.read();
    if (event.type === 'extension_error') assert.fail(event.error);
    if (event.method === 'notify') notices.push(event.message);
    if (event.type === 'response' && event.id === message) {
      assert.equal(event.data?.disposition, 'handled', JSON.stringify(event));
      return notices;
    }
  }
}

test('pi update --extensions refreshes Jobs helpers on same-process CLI and SDK reload', { timeout: 90000 }, async t => {
  const cwd = mkdtempSync(join(tmpdir(), 'bitter-reload-'));
  const agentDir = join(cwd, 'agent');
  const origin = join(cwd, 'origin.git');
  const pkg = join(agentDir, 'git', repo);
  // PI_OFFLINE skips package updates entirely. Allow only local Git transport and offline npm instead.
  const env = {
    HOME: cwd, TMPDIR: cwd, PATH: process.env.PATH, PI_CODING_AGENT_DIR: agentDir, PI_SKIP_VERSION_CHECK: '1',
    npm_config_offline: 'true', npm_config_ignore_scripts: 'true', GIT_CONFIG_NOSYSTEM: '1',
    GIT_ALLOW_PROTOCOL: 'file', GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: `url.${pathToFileURL(origin)}.insteadOf`, GIT_CONFIG_VALUE_0: `https://${repo}`,
  };
  const children = [];
  t.after(async () => {
    await Promise.all(children.map(async child => {
      if (child.kill()) await once(child, 'close');
    }));
    rmSync(cwd, { force: true, recursive: true });
  });
  const run = (cmd, args, input) => execFileSync(cmd, args, { cwd, env, input, encoding: 'utf8', timeout: 30000 }).trim();
  const git = (...args) => run('git', args);
  git('init', '--bare', '-q', '-b', 'main', origin);
  // Import directly into the disposable bare repo; no worktree, index, or Git identity needed.
  function revision(files, parent) {
    const base = parent ? 'from ' + parent + '\n' : '';
    const blobs = Array.from(files, ([file, text]) => `M 100644 inline ${file}\ndata ${Buffer.byteLength(text)}\n${text}\n`);
    run('git', ['-C', origin, 'fast-import', '--quiet'],
      `commit refs/heads/main\ncommitter Fixture <pi@example.invalid> 1 +0000\ndata 3\npkg\n${base}${blobs.join('')}\n`);
    return git('-C', origin, 'rev-parse', 'HEAD');
  }
  const { initial, changes } = revisions();
  const first = revision(initial);
  run(process.execPath, [cli, 'install', '--no-approve', `git:${repo}@main`]);
  assert.equal(git('-C', pkg, 'rev-parse', 'HEAD'), first);

  function start(script, ...args) {
    const child = spawn(process.execPath, [script, ...args], {
      cwd, env: { ...env, PI_OFFLINE: '1' }, stdio: ['pipe', 'pipe', 'inherit'], timeout: 60000,
    });
    children.push(child);
    const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
    return {
      send: data => child.stdin.write(JSON.stringify(data) + '\n'),
      async read() {
        const { done, value } = await lines.next();
        assert.ok(!done, script + ' exited before replying');
        return JSON.parse(value);
      },
    };
  }
  const pi = start(cli, '--mode', 'rpc', '--no-session', '--no-mcp', '--no-skills', '--no-context-files',
    '-e', join(import.meta.dirname, 'probe.mjs'));
  const sdk = start(join(import.meta.dirname, 'sdk.mjs'), join(pkg, 'extensions/jobs.ts'));
  async function snapshot() {
    sdk.send('reload');
    return { cli: await command(pi, '/probe-status'), sdk: await sdk.read() };
  }
  assert.deepEqual(await snapshot(), { cli: ['v1:idle'], sdk: { reply: 'v1:idle', inspector: [empty, 'Esc close'] } });

  const second = revision(changes, first);
  run(process.execPath, [cli, 'update', '--extensions', '--no-approve']);
  assert.equal(git('-C', pkg, 'rev-parse', 'HEAD'), second);
  for (const [file, text] of changes) assert.equal(readFileSync(join(pkg, file), 'utf8'), text);
  assert.deepEqual(await command(pi, '/probe-status'), ['v1:idle']);
  await command(pi, '/probe-reload');
  assert.deepEqual(await snapshot(), { cli: ['v2:idle'], sdk: { reply: 'v2:idle', inspector: ['updated inspector', 'Escape close'] } });
});
