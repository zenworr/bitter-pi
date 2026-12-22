// Run one benchmark cell in a separate Pi home. Only load this checkout's code.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { Server, Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import pkg from '../package.json' with { type: 'json' };

const root = resolve(import.meta.dirname, '..');
export const suite = pkg.pi.extensions.map(p => join(root, p));
export function runCell(file, args, { shell = false, maxConcurrent, large = false } = {}) {
  const home = mkdtempSync(join(realpathSync(tmpdir()), 'pi-bench-'));
  try {
    const cwd = join(home, 'project'), agentDir = join(home, 'agent');
    mkdirSync(join(cwd, '.git'), { recursive: true });
    mkdirSync(agentDir);
    if (maxConcurrent) writeFileSync(join(agentDir, 'subagents.json'), JSON.stringify({ maxConcurrent }));
    const reads = [home, file, import.meta.filename, join(root, 'package.json'), realpathSync(join(root, 'node_modules')),
      join(root, 'extensions'), join(root, 'src')];
    const result = spawnSync(process.execPath, ['--permission', ...reads.map(p => '--allow-fs-read=' + p),
      '--allow-fs-write=' + home, ...(shell ? ['--allow-child-process', '--disable-warning=PERM0002'] : []),
      ...(large ? ['--max-old-space-size=6144', '--allow-worker', '--disable-warning=PERM0006'] : []),
      file, ...args.map(String)], {
      cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'], timeout: large ? 900000 : 120000, killSignal: 'SIGKILL',
      env: { HOME: home, TMPDIR: home, PI_OFFLINE: '1', PI_CODING_AGENT_DIR: agentDir,
        PI_CODING_AGENT_SESSION_DIR: join(home, 'sessions'), JITI_FS_CACHE: join(home, 'jiti'),
        PI_CODEMODE_MAX_WORKERS: '1', LANG: 'en_US.UTF-8', TZ: 'UTC', PATH: '/bin:/usr/bin', NODE: process.execPath },
    });
    if (result.error) throw result.error;
    assert.equal(result.status, 0, [file, ...args].join(' '));
    return JSON.parse(result.stdout);
  } finally { rmSync(home, { recursive: true, force: true }); }
}

if (process.permission) {
  const { HOME, PI_CODING_AGENT_DIR } = process.env;
  assert(process.env.PI_OFFLINE === '1' && process.cwd() === join(HOME, 'project') && PI_CODING_AGENT_DIR === join(HOME, 'agent'));
  let blocked = 0;
  const deny = globalThis.fetch = Socket.prototype.connect = () => { blocked++; throw Error('offline benchmark'); };
  // Only the session inbox in a fresh directory directly inside this cell.
  const listen = Server.prototype.listen;
  Server.prototype.listen = function (path) {
    if (typeof path !== 'string' || !path.startsWith(HOME + '/') || !/^bp-[a-zA-Z0-9]{6}\/in$/.test(path.slice(HOME.length + 1)) ||
      realpathSync(dirname(path)) !== dirname(path)) deny();
    return listen.call(this, path);
  };
  process.on('exit', () => assert.equal(blocked, 0));
}
