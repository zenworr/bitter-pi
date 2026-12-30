// Decide what to run once. Missing history, new infrastructure and unknown paths
// take the same route as a release, not the documentation shortcut.
import { execFileSync } from 'node:child_process';
import { appendFileSync } from 'node:fs';

function documentation(path) {
  // Markdown under src/ includes agent-facing references shipped in the package.
  return (/\.md$/.test(path) && (!path.includes('/') || path.startsWith('docs/'))) ||
    /^(benchmarks|computer\/(macos|kde)|evals(\/continue)?|extcheck(\/sdk)?)\/README\.md$/.test(path) ||
    /^screenshots\/.*\.(png|svg)$/.test(path);
}

const scenario = /^extcheck\/[\w-]+\.ts$/;
const control = /^extcheck\/controls\/[\w-]+\.mjs$/;

export function scope(paths) {
  if (!paths.length) return 'full';
  if (paths.every(documentation)) return paths.includes('docs/sdk.md') ? 'examples' : 'docs';
  for (const path of paths) {
    if (documentation(path) || scenario.test(path) || control.test(path)) continue;
    if (!/^(src|extensions|test|evals|computer|bin|extcheck\/sdk)\//.test(path)) return 'full';
  }
  return 'routine';
}

export function plan(mode, paths) {
  if (mode === 'docs' || mode === 'qualified') return {};
  const platform = [{ os: 'ubuntu-latest', suite: 'package', pack: true, jobs: mode !== 'examples' }];
  if (mode === 'examples') return { platform };
  const full = mode === 'full';
  const touches = pattern => full || paths.some(p => pattern.test(p));
  const shared = touches(/^(bin|src\/shared|test\/shared)\//);
  const native = shared || touches(/^(computer\/|(src|test)\/computer\/|extensions\/computer\.|src\/browser\/extension\/(icons\/|bitter-pi\.svg))/);
  const browser = shared || touches(/^((src|test)\/browser\/|extensions\/browser\.)/);
  const agents = shared || touches(/^((src|test)\/agents\/|extensions\/agents\.)/);
  const jobs = agents || touches(/^((src|test)\/(jobs|pack|sdk|reload)\/|extensions\/jobs\.)/);
  if (native) platform.push({ os: 'ubuntu-latest', suite: 'native', native: true });
  // More than three simultaneous Mac jobs repeatedly expired in the hosted queue.
  // Split the slower Intel work in two. One Apple silicon runner covers everything.
  const intel = 'macos-26-intel';
  if (full) {
    platform.push(
      { os: 'macos-15', suite: 'all', native: true, pack: true, browser: true, jobs: true, tests: true },
      { os: intel, suite: 'desktop', native: true, pack: true },
      { os: intel, suite: 'runtime', browser: true, jobs: true, tests: true },
    );
  } else {
    if (native) platform.push({ os: intel, suite: 'desktop', native });
    if (browser || jobs) platform.push({ os: intel, suite: 'runtime', browser, jobs, pack: jobs });
  }
  if (agents) platform.push({ os: 'windows-latest', suite: 'tests' });

  const extcheck = [];
  for (let part = 1; part <= 8; part++) extcheck.push({ suite: 'scenarios', part });
  extcheck.push({ suite: 'sdk', part: 1 });
  if (full) for (let part = 1; part <= 6; part++) extcheck.push({ suite: 'controls', part });
  else if (paths.some(p => scenario.test(p) || control.test(p))) extcheck.push({ suite: 'controls', part: 'all' });
  return { platform, extcheck, performance: ['normal', 'big'], check: ['core', 'agents', 'smoke'] };
}

if (import.meta.main) {
  const { BASE, GITHUB_OUTPUT, QUALIFIED } = process.env;
  let paths = [];
  if (BASE) {
    try {
      paths = execFileSync('git', ['diff', '--name-only', '--no-renames', '-z', BASE, 'HEAD'], { encoding: 'utf8' }).split('\0').filter(Boolean);
    } catch { console.warn('Base unavailable; running all checks.'); }
  }
  const mode = QUALIFIED ? 'qualified' : scope(paths);
  const jobs = plan(mode, paths);
  const changed = paths.filter(p => scenario.test(p) || control.test(p));
  console.log(mode, jobs);
  for (const [key, value] of Object.entries({ mode, jobs: JSON.stringify(jobs), changed: JSON.stringify(changed) }))
    appendFileSync(GITHUB_OUTPUT, `${key}=${value}\n`);
}
