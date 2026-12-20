// Linux. One fresh Node process, Pi home and project per cell. All model replies
// are local. The memory check protects this benchmark host, not the extension.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { availableParallelism, tmpdir, totalmem } from 'node:os';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import pkg from '../../package.json' with { type: 'json' };

const dir = import.meta.dirname,
  root = resolve(dir, '../..');
const {
  values: { smoke },
  positionals,
} = parseArgs({ allowPositionals: true, options: { smoke: { type: 'boolean', default: false } } });
const base = '0.11.0',
  version = pkg.version;
const profiles = ['stock', base, version];
const counts = smoke ? [4] : [100, 256, 512];
const widths = smoke ? [4] : [8, 32, 64, 80, 96, 128, 256, 384, 512, 640];
const plan = {
  quiet: [...profiles, ...profiles.toReversed()].map((profile, i) => ({
    version: profile,
    pass: i < 3 ? 1 : 2,
    n: smoke ? 1000 : 100000,
  })),
  retained: (smoke ? [500] : [10000, 100000]).map(n => ({ n })),
  resume: [{ n: smoke ? 20 : 2000 }],
  bash: (smoke ? [10] : [100, 500, 1000]).map(n => ({ n })),
  agents: [...new Set([...counts, ...widths.filter(n => n <= 80)])]
    .map(n => ({ n, mode: 'direct' }))
    .concat(widths.map(n => ({ n, mode: 'code' }))),
  javascript: widths.map(n => ({ n })),
  mail: [{ n: smoke ? 10 : 5000 }],
};
const cells = positionals.length ? positionals : Object.keys(plan);
for (const name of cells) {
  assert(Object.hasOwn(plan, name), `Expected ${Object.keys(plan).join(', ')}`);
  for (const options of plan[name]) {
    const cell = {
      name,
      version,
      ...options,
      smoke,
      node: process.version,
      cores: availableParallelism(),
      ramMiB: totalmem() / 2 ** 20,
      availableMiB: process.availableMemory() / 2 ** 20,
    };
    if (name === 'javascript' || options.mode === 'code') cell.budgetMiB = 512 + 17 * options.n;
    // The pilot measured about 15 MiB per additional worker. Reserve at
    // least another GiB for the host, plus a separate SDK and harness budget.
    const outcome = cell.budgetMiB > cell.availableMiB - 1024 ? { skipped: 'memory budget' } : run(cell);
    console.log(JSON.stringify({ ...cell, ...outcome }, (_, v) => (typeof v === 'number' ? +v.toFixed(3) : v)));
  }
}
function run(cell) {
  const home = mkdtempSync(join(realpathSync(tmpdir()), 'bitter-process-'));
  try {
    const cwd = join(home, 'project'),
      agentDir = join(home, 'agent');
    mkdirSync(join(cwd, '.git'), { recursive: true });
    mkdirSync(join(agentDir, 'extensions'), { recursive: true });
    if (cell.version === base) {
      const input = execFileSync('git', [
        '--no-optional-locks',
        '-C',
        root,
        'archive',
        'v' + base,
        'package.json',
        'extensions',
        'src',
      ]);
      execFileSync('tar', ['-xf', '-', '-C', home], { input });
    }
    const reads = [
      home,
      dir,
      join(dir, '../offline.mjs'),
      join(root, 'package.json'),
      realpathSync(join(root, 'node_modules')),
      join(root, 'extensions'),
      join(root, 'src'),
      '/proc/self',
      '/proc/meminfo',
    ];
    const result = spawnSync(
      process.execPath,
      [
        '--permission',
        '--allow-worker',
        '--allow-child-process',
        '--expose-gc',
        '--disable-warning=PERM0002',
        '--disable-warning=PERM0006',
        '--allow-fs-write=' + home,
        ...reads.map(p => '--allow-fs-read=' + p),
        join(dir, 'cell.mjs'),
      ],
      {
        cwd,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'inherit'],
        timeout: 600000,
        killSignal: 'SIGKILL',
        env: {
          HOME: home,
          TMPDIR: home,
          PI_OFFLINE: '1',
          PI_CODING_AGENT_DIR: agentDir,
          PI_CODING_AGENT_SESSION_DIR: join(home, 'sessions'),
          JITI_FS_CACHE: join(home, 'jiti'),
          LANG: 'en_US.UTF-8',
          TZ: 'UTC',
          PATH: '/bin:/usr/bin',
          BENCH_CELL: JSON.stringify(cell),
        },
      }
    );
    if (result.error) throw result.error;
    assert.equal(result.status, 0, JSON.stringify(cell));
    return JSON.parse(result.stdout);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}
