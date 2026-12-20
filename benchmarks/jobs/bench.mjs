// Node 24, POSIX, Bash, local git tag v0.11.0 + tar for the Bash baseline. Run sequentially on an idle host, from the checkout:
// node benchmarks/jobs/bench.mjs [--smoke] [bash|workers|mixed|js|poll ...] > jobs.jsonl
// No selectors = all. Two independent passes, reversed order, fresh Pi/process per row.
// Jobs alone for bash/js/poll, Agents alone for workers, both for mixed. Times
// exclude loading Pi/roots. Distributions: median, nearest-rank p95, min/max.
// processPeakMiB is lifetime SDK RSS (includes warm-up and workers, not subprocesses).
// Only the temporary home gets fixture settings. Like offline.mjs, run trusted code only.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { availableParallelism, cpus, tmpdir, totalmem } from 'node:os';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import pkg from '../../package.json' with { type: 'json' };

const dir = import.meta.dirname, root = resolve(dir, '../..');
const { values: { smoke }, positionals } = parseArgs({ allowPositionals: true, options: { smoke: { type: 'boolean', default: false } } });
const git = (...args) => execFileSync('git', ['--no-optional-locks', '-C', root, ...args]);
const host = { node: process.version, cpu: cpus()[0].model, cores: availableParallelism(), ramMiB: totalmem() / 2 ** 20 };
const width = smoke ? 4 : 256;
const plan = {
  bash: [{ baseline: 'v0.11.0' }, {}],
  workers: [{ mode: 'direct', width }, ...(smoke ? [2] : [2, 4, 8, 16, 32, 64, 128, 256])
    .map(limit => ({ mode: 'code', width, limit }))],
  mixed: [4, null].map(limit => ({ mode: 'held', width: smoke ? 3 : 8, limit })),
  js: [{ mcp: false }, { mcp: true }],
  poll: [{ mcp: true, reads: smoke ? 5 : 1025, sleepMs: 10 }],
};
const selected = positionals.length ? positionals : Object.keys(plan);
for (const name of selected) assert(Object.hasOwn(plan, name), 'Expected bash, workers, mixed, js or poll');
const cells = selected.flatMap(name => plan[name].map(options => ({ name, ...options })));
for (const pass of smoke ? [1] : [1, 2]) {
  for (const cell of pass === 1 ? cells : cells.toReversed()) {
    // Leave at least 40% available. Budget for Pi, agent sessions and transient
    // worker overlap, not just a QuickJS heap. Never start a partial smaller batch.
    const availableMiB = Math.floor(process.availableMemory() / 2 ** 20);
    const budgetMiB = cell.name === 'workers' ? 512 + 3 * width + 64 * (cell.limit ?? 1) : 1024;
    const meta = { ...host, version: cell.baseline ?? `v${pkg.version}`,
      pass, smoke, ...cell, availableMiB, budgetMiB };
    const result = budgetMiB > 0.6 * availableMiB ? { skipped: 'memory budget' } : run({ ...cell, smoke });
    console.log(JSON.stringify({ ...meta, ...result }, (_, v) => typeof v === 'number' ? +v.toFixed(3) : v));
  }
}

function run(cell) {
  const home = mkdtempSync(join(realpathSync(tmpdir()), 'pi-jobs-bench-'));
  try {
    const cwd = join(home, 'project'), agentDir = join(home, 'agent');
    mkdirSync(join(cwd, '.git'), { recursive: true });
    mkdirSync(join(agentDir, 'extensions'), { recursive: true });
    if (cell.baseline) {
      const input = git('archive', cell.baseline, 'package.json', 'extensions', 'src');
      execFileSync('tar', ['-xf', '-', '-C', home], { input });
    }
    const reads = [home, dir, join(dir, '../offline.mjs'), join(root, 'package.json'),
      realpathSync(join(root, 'node_modules')), join(root, 'extensions'), join(root, 'src')];
    const result = spawnSync(process.execPath, ['--permission', '--allow-worker', '--allow-child-process',
      '--disable-warning=PERM0002', '--disable-warning=PERM0006', '--expose-gc', '--allow-fs-write=' + home,
      ...reads.map(p => '--allow-fs-read=' + p), join(dir, 'host.mjs')], {
      cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'], timeout: 600000, killSignal: 'SIGKILL',
      env: { HOME: home, TMPDIR: home, PI_OFFLINE: '1', PI_CODING_AGENT_DIR: agentDir,
        PI_CODING_AGENT_SESSION_DIR: join(home, 'sessions'), JITI_FS_CACHE: join(home, 'jiti'),
        PI_CODEMODE_MAX_WORKERS: cell.limit ?? undefined, LANG: 'en_US.UTF-8', TZ: 'UTC', PATH: '/bin:/usr/bin',
        BENCH_CELL: JSON.stringify(cell) },
    });
    if (result.error) throw result.error;
    assert.equal(result.status, 0, JSON.stringify(cell));
    return JSON.parse(result.stdout);
  } finally { rmSync(home, { recursive: true, force: true }); }
}
