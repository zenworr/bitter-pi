import assert from 'node:assert/strict';
import { execFile, execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { createConnection, createServer } from 'node:net';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';

// The SSH tests run an unprivileged sshd on loopback with throwaway keys, a temporary remote
// HOME and runtime directory, and dummy desktop servers. sshd needs extra setup as root or on
// macOS: BITTER_PI_SSH_TESTS=1 tries anyway.
const sshd = '/usr/sbin/sshd';
const skip = process.platform === 'win32' || !existsSync(sshd) ? 'needs OpenSSH server'
  : !(process.platform === 'linux' && process.getuid()) && !process.env.BITTER_PI_SSH_TESTS && 'set BITTER_PI_SSH_TESTS=1';
const sshTest = (name, fn) => test(name, { skip, timeout: 30000 }, fn);
const exec = promisify(execFile);
const both = ['computer', 'browser'];
const url = path => JSON.stringify(new URL(`../../src/${path}`, import.meta.url).href);
const script = code => ['--input-type=module', '-e',
  `Object.defineProperty(process, 'platform', { value: process.env.TEST_PLATFORM });\n${code}`, '--'];
const cli = script(`const { run } = await import(${url('shared/connect.mjs')});
try { console.log(await run(process.argv.slice(1))); } catch (e) { console.error(e.message); process.exitCode = 1; }`);
// Remote Pi: the real extension with its default path or a printed override.
const ping = tool => script(`let tool;
(await import(${url(`${tool}/index.ts`)})).default({ on() {}, events: { on() {}, emit() {} }, registerCommand() {}, registerTool(t) { tool = t; } });
const ctx = { sessionManager: { getSessionId: () => 'remote' } };
try { console.log((await tool.execute('1', { method: 'ping', timeoutMs: 5000 }, undefined, undefined, ctx)).structuredContent); }
catch (e) { console.log('error: ' + e.message); }
process.exit();`);
const entry = path => lstatSync(path, { throwIfNoEntry: false });
const mode = path => statSync(path).mode & 0o777;
const executable = (path, text) => writeFileSync(path, `#!/bin/sh\n${text}\n`, { mode: 0o755 });

async function until(check, message) {
  for (let i = 0; i < 400; i++) {
    if (check()) return;
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  assert.fail(message());
}

// Answers with its label, so a reply proves which socket was reached.
async function serve(t, path, label) {
  mkdirSync(dirname(path), { recursive: true });
  const server = createServer(client => client.on('error', () => {}).on('data', data =>
    client.write(JSON.stringify({ id: JSON.parse(data).id, result: label }) + '\n')));
  await once(server.listen(path), 'listening');
  const close = () => new Promise(resolve => server.close(resolve));
  t.after(close);
  return close;
}

async function fixture(t, { platform = 'linux', remote = 'linux', server = '', client = '', trust = true, runtime = 'run', local = 'run' } = {}) {
  const dir = mkdtempSync('/tmp/connect-'), file = name => join(dir, name), children = [];
  t.after(async () => {
    for (const child of children.reverse()) {
      if (child.exitCode !== null || child.signalCode) continue;
      child.kill();
      await once(child, 'exit');
    }
    rmSync(dir, { recursive: true, force: true });
  });
  const read = name => existsSync(file(name)) ? readFileSync(file(name), 'utf8') : '';
  const pi = { HOME: file('pi'), XDG_RUNTIME_DIR: file(`pi/${runtime}`), PATH: `${dir}/pi/bin:/usr/bin:/bin` };
  const desk = { HOME: file('desk'), XDG_RUNTIME_DIR: file(`desk/${local}`), PATH: `${dir}/desk/bin:${process.env.PATH}`, TEST_PLATFORM: platform,
    BITTER_BROWSER_SOCKET: '/nonexistent/other-desktop.sock' }; // Only Pi reads overrides.
  for (const path of [`${pi.HOME}/bin`, pi.XDG_RUNTIME_DIR, `${desk.HOME}/bin`]) mkdirSync(path, { recursive: true });
  for (const key of ['host', 'user']) execFileSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', file(key)]);
  executable(file('pi/bin/uname'), `echo ${remote === 'darwin' ? 'Darwin' : 'Linux'}`);

  const probe = createServer().listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const { port } = probe.address();
  await new Promise(resolve => probe.close(resolve));
  writeFileSync(file('sshd_config'), `${server}
ListenAddress 127.0.0.1
Port ${port}
HostKey ${dir}/host
AuthorizedKeysFile ${dir}/user.pub
StrictModes no
PasswordAuthentication no
KbdInteractiveAuthentication no
PermitUserRC no
PidFile none
SetEnv ${Object.entries(pi).map(([k, v]) => `"${k}=${v}"`).join(' ')}\n`);
  writeFileSync(file('known_hosts'), trust ? `pihost ${read('host.pub')}` : '');
  writeFileSync(file('ssh_config'), `Host pihost
HostName 127.0.0.1
HostKeyAlias pihost
Port ${port}
IdentityFile ${dir}/user
IdentitiesOnly yes
IdentityAgent none
UserKnownHostsFile ${dir}/known_hosts
GlobalKnownHostsFile none
BatchMode yes
${client}\n`);
  // Replaces ~/.ssh/config, which OpenSSH finds through the account rather than HOME.
  const ssh = execFileSync('sh', ['-c', 'command -v ssh'], { encoding: 'utf8' }).trim();
  executable(file('desk/bin/ssh'), `echo "$$ $*" >> '${dir}/calls'; exec '${ssh}' -F '${dir}/ssh_config' "$@"`);
  const daemon = spawn(sshd, ['-D', '-f', file('sshd_config'), '-E', file('sshd.log')], { stdio: 'ignore' });
  children.push(daemon);
  await until(() => read('sshd.log').includes('Server listening') || daemon.exitCode !== null, () => 'sshd did not start');
  assert.equal(daemon.exitCode, null, read('sshd.log'));

  const path = (env, os, tool) => `${os === 'darwin' ? `${env.HOME}/Library/Caches` : env.XDG_RUNTIME_DIR}/bitter-${tool}/control.sock`;
  const published = tool => path(pi, remote, tool);
  function start(args = []) {
    const child = spawn(process.execPath, [...cli, 'pihost', ...args], { env: desk, stdio: ['ignore', 'pipe', 'pipe'] });
    children.push(child);
    const run = { child, output: '', closed: once(child, 'close').then(([code]) => code) };
    for (const stream of [child.stdout, child.stderr]) stream.on('data', data => { run.output += data; });
    return run;
  }
  async function connect(...args) {
    const run = start(...args);
    await until(() => run.output.includes('Ctrl+C') || run.child.exitCode !== null, () => run.output);
    assert.equal(run.child.exitCode, null, run.output);
    run.overrides = Object.fromEntries([...run.output.matchAll(/(BITTER_\w+_SOCKET)=(\S+)/g)].map(m => m.slice(1)));
    const calls = read('calls').trim().split('\n');
    run.pid = parseInt(calls.at(-2));
    const [socket, dir] = calls.at(-1).match(/(\/tmp\/bitter-pi\.\w+)\/\w+\/control\.sock/);
    run.dirs = [calls.at(-2).match(/-S (\S+)\/ssh/)[1], dir];
    // The remote end notices a lost connection asynchronously.
    run.gone = () => until(() => !run.dirs.some(existsSync), () => `left behind: ${run.dirs}`);
    // Stops with a client connected through the forward.
    run.stop = async signal => {
      const client = createConnection(socket).on('error', () => {});
      client.write('{"id":1}\n');
      await once(client, 'data');
      const disconnected = once(client, 'close');
      run.child.kill(signal);
      await disconnected;
      assert.equal(await run.closed, 0, run.output);
      assert.match(run.output, /Disconnected\.\n$/);
      await run.gone();
    };
    return run;
  }
  const reach = async (tool, env) => (await exec(process.execPath, ping(tool), { env: { ...pi, TEST_PLATFORM: remote, ...env } })).stdout.trim();
  return { file, read, start, connect, reach, published, local: tool => path(desk, platform, tool) };
}

for (const [platform, remote] of [['linux', 'linux'], ['darwin', 'darwin']]) {
  sshTest(`one login shares both tools at Pi’s ${platform} default paths, privately, until Ctrl+C`, async t => {
    const f = await fixture(t, { platform, remote });
    for (const tool of both) await serve(t, f.local(tool), tool);
    const run = await f.connect();
    assert.deepEqual(run.overrides, {});
    const [control, sockets] = run.dirs;
    assert(!existsSync(control)); // Nothing local is left to clean up, even after SIGKILL.
    assert.equal(mode(sockets), 0o700);
    for (const tool of both) {
      assert.equal(await f.reach(tool), tool);
      assert.equal(mode(dirname(f.published(tool))), 0o700);
    }
    assert.equal(f.read('sshd.log').match(/Accepted publickey/g).length, 1);
    await run.stop('SIGINT');
    for (const tool of both) assert(!entry(f.published(tool)));
  });
}

sshTest('access can turn on, off and on again while connected; losing SSH ends the command and cleans up', async t => {
  const f = await fixture(t), run = await f.connect();
  for (let i = 0; i < 2; i++) {
    assert.match(await f.reach('computer'), /^error: /);
    const close = await serve(t, f.local('computer'), 'on');
    assert.equal(await f.reach('computer'), 'on');
    await close();
  }
  process.kill(run.pid, 'SIGKILL');
  assert.equal(await run.closed, 1);
  assert.match(run.output, /SSH connection to pihost ended/);
  await run.gone();
  for (const tool of both) assert(!entry(f.published(tool)));
});

sshTest('one tool works alone with awkward paths and an ssh_config that shares connections and sets a command', async t => {
  const f = await fixture(t, { runtime: 'run time', local: 'own:50%h \\x', client: 'ControlMaster auto\nControlPath none\nControlPersist yes\n' +
    'RemoteCommand exit 9\nRequestTTY force\nForkAfterAuthentication yes\nSessionType none\nStdinNull yes\nExitOnForwardFailure yes\nRemoteForward /nonexistent/sock /nonexistent/sock' });
  await serve(t, f.local('browser'), 'browser');
  const run = await f.connect(['browser']);
  assert.equal(await f.reach('browser'), 'browser');
  assert(!entry(dirname(f.published('computer'))));
  await run.stop('SIGTERM');
  assert(!entry(f.published('browser')));
});

sshTest('occupied paths are kept and get a working override; connections end independently', async t => {
  const f = await fixture(t), stale = '/nonexistent/stale.sock';
  for (const tool of both) await serve(t, f.local(tool), 'desktop');
  mkdirSync(dirname(f.published('browser')));
  symlinkSync(stale, f.published('browser'));
  const first = await f.connect(), second = await f.connect();
  assert.deepEqual(Object.keys(first.overrides), ['BITTER_BROWSER_SOCKET']);
  assert.match(second.output, /^\s*BITTER_COMPUTER_SOCKET=\S+ BITTER_BROWSER_SOCKET=\S+ pi$/m);
  for (const tool of both) assert.equal(await f.reach(tool, second.overrides), 'desktop');
  await second.stop('SIGHUP');
  assert.equal(await f.reach('computer'), 'desktop');
  // A helper started on the remote desktop takes its own path back.
  rmSync(f.published('computer'));
  await serve(t, f.published('computer'), 'remote desktop');
  await first.stop('SIGINT');
  assert.equal(await f.reach('computer'), 'remote desktop');
  assert.equal(readlinkSync(f.published('browser')), stale);
});

sshTest('a remote desktop app keeps its default path even while its access is off', async t => {
  const f = await fixture(t), lock = join(dirname(f.published('computer')), 'lock');
  for (const tool of both) await serve(t, f.local(tool), tool);
  mkdirSync(dirname(lock));
  writeFileSync(lock, '');
  const run = await f.connect();
  assert.deepEqual(Object.keys(run.overrides), ['BITTER_COMPUTER_SOCKET']);
  assert(!entry(f.published('computer')));
  for (const tool of both) assert.equal(await f.reach(tool, run.overrides), tool);
  await run.stop('SIGINT');
  assert(entry(lock));
});

for (const [name, options, expected] of [
  ['an unknown host key', { trust: false }, /Host key verification failed/],
  ['a refused login', { server: 'PubkeyAuthentication no' }, /Permission denied/],
  ['forbidden forwarding', { server: 'AllowStreamLocalForwarding no' }, /forward/i],
]) {
  sshTest(`${name} fails with OpenSSH’s error and publishes nothing`, async t => {
    const f = await fixture(t, options), run = f.start();
    assert.equal(await run.closed, 1);
    assert.match(run.output, expected);
    assert.match(run.output, /SSH connection to pihost ended/);
    for (const tool of both) assert(!entry(dirname(f.published(tool))));
    if (options.trust === false) assert.equal(f.read('known_hosts'), '');
    const dirs = f.read('calls').match(/\/tmp\/bitter-pi[-.]\w+/g);
    await until(() => !dirs.some(existsSync), () => `left behind: ${dirs}`);
  });
}

test('help and invalid arguments do not need ssh; a missing ssh is named', { skip: process.platform === 'win32' }, async () => {
  const call = (...args) => exec(process.execPath, [...cli, ...args], { env: { PATH: '/nonexistent', TEST_PLATFORM: 'linux' } });
  for (const flag of ['--help', '-h']) assert.match((await call(flag)).stdout, /^Usage: bitter-pi connect HOST \[computer\|browser\]/);
  for (const args of [[], ['-oProxyCommand=true'], ['host', 'both'], ['host', 'browser', 'extra']]) {
    await assert.rejects(call(...args), e => e.code === 1 && e.stderr.startsWith('Usage: '));
  }
  await assert.rejects(call('host'), e => e.code === 1 && /ssh ENOENT/.test(e.stderr));
});
