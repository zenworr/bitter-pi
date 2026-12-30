import assert from 'node:assert/strict';
import { execFile, execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { globSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { registry } from './registry.mjs';

const archive = process.env.BITTER_PI_TARBALL && resolve(process.env.BITTER_PI_TARBALL);
const root = resolve(import.meta.dirname, '../..');
const cli = join(root, 'node_modules/.bin/pi');
const repo = 'github.com/fixture/reload';
const empty = 'No background jobs in this conversation branch';

// Only helpers change. Neither the entry point nor its re-export target gets a cache buster.
function changesFor(dir, artifact) {
  const changes = new Map();
  function patch(name, before, after) {
    const file = artifact ? 'src/jobs/index.cjs' : join('src/jobs', name);
    const text = changes.get(file) ?? readFileSync(join(dir, file), 'utf8');
    assert.ok(text.includes(before), `missing fixture anchor in ${name}`);
    changes.set(file, text.replace(before, after));
  }
  patch('status.ts', 'bitter-pi:jobs:status', 'bitter-pi:jobs:status-updated');
  patch('inspect.ts', empty, 'updated inspector');
  if (artifact) patch('display', '"escape", "Esc"', '"escape", "Escape"');
  else patch('../shared/display.ts', "'escape', 'Esc'", "'escape', 'Escape'");
  return changes;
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

const source = archive ? 'Git → npm → pinned rollback' : 'Git';
test(`${source}: pi update --extensions refreshes Jobs helpers on same-process CLI and SDK reload`, { timeout: 90000 }, async t => {
  const cwd = mkdtempSync(join(tmpdir(), 'bitter-reload-'));
  const agentDir = join(cwd, 'agent');
  const origin = join(cwd, 'origin.git');
  const checkout = join(agentDir, 'git', repo);
  const pkg = archive ? join(agentDir, 'npm/node_modules/bitter-pi') : checkout;
  // PI_OFFLINE skips updates entirely. Allow local Git and keep npm offline until the loopback registry is ready.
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
  const files = globSync(['extensions/*.ts', 'src/**/*.{ts,mjs}', 'package.json', 'package-lock.json'], { cwd: root });
  const first = revision(new Map(files.map(file => [file, readFileSync(join(root, file), 'utf8')])));
  const manage = (...args) => promisify(execFile)(process.execPath, [cli, ...args, '--no-approve'], { cwd, env, timeout: 30000 });
  await manage('install', `git:${repo}`);
  assert.equal(git('-C', checkout, 'rev-parse', 'HEAD'), first);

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
  const npm = archive && await registry(t, cwd, archive);
  const installed = () => JSON.parse(readFileSync(join(pkg, 'package.json'))).version;
  if (npm) {
    assert.deepEqual(await command(pi, '/probe-status'), ['v1:idle']);
    await manage('remove', `git:${repo}`);
    delete env.npm_config_offline;
    env.npm_config_registry = npm.url;
    env.npm_config_fetch_retries = '0';
    env.npm_config_update_notifier = 'false';
    await manage('install', 'npm:bitter-pi');
    assert.equal(installed(), npm.version);
    assert.deepEqual(JSON.parse(readFileSync(join(agentDir, 'settings.json'))).packages, ['npm:bitter-pi']);
    await command(pi, '/probe-reload');
  }
  const sdk = start(join(import.meta.dirname, 'sdk.mjs'), join(pkg, 'extensions/jobs.ts'));
  async function snapshot() {
    sdk.send('reload');
    return { cli: await command(pi, '/probe-status'), sdk: await sdk.read() };
  }
  const original = { cli: ['v1:idle'], sdk: { reply: 'v1:idle', inspector: [empty, 'Esc close'] } };
  assert.deepEqual(await snapshot(), original);

  const changes = changesFor(pkg, !!npm);
  const second = npm ? npm.update(changes) : revision(changes, first);
  await manage('update', '--extensions');
  assert.equal(npm ? installed() : git('-C', pkg, 'rev-parse', 'HEAD'), second);
  for (const [file, text] of changes) assert.equal(readFileSync(join(pkg, file), 'utf8'), text);
  assert.deepEqual(await command(pi, '/probe-status'), ['v1:idle']);
  await command(pi, '/probe-reload');
  assert.deepEqual(await snapshot(), { cli: ['v2:idle'], sdk: { reply: 'v2:idle', inspector: ['updated inspector', 'Escape close'] } });
  if (npm) {
    await manage('install', `npm:bitter-pi@${npm.version}`);
    await manage('update', '--extensions');
    assert.equal(installed(), npm.version);
    await command(pi, '/probe-reload');
    assert.deepEqual(await snapshot(), original);
  }
});
