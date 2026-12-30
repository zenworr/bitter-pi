// From the source checkout, with the release in ../compiled:
//   node extcheck/shard.mjs scenarios 1..8 [--prove | --changed]
//   node extcheck/shard.mjs controls 1..6|all [--changed]
// --changed reads newline-separated paths relative to the checkout from CHANGED.
import { spawnSync } from 'node:child_process';
import { readdirSync } from 'node:fs';

// Pin only the expensive cases (hosted run 52837160609). Spread the rest, including
// new tests, in name order. Leave the last three alone: extra measurement rounds can double their cost.
const scenarios = [
  ['agents', 'jobs'],
  ['browser-load', 'branches'],
  ['archive-churn', 'events-load', 'history-branches', 'computer'],
  ['store-history', 'system-growth'],
  ['store-churn'],
  ['pressure'],
  ['compactions'],
  ['swarm'],
];
const controls = [
  ['system-growth', 'recovery', 'computer', 'steering'],
  ['swarm'],
  ['conversation', 'archive-churn', 'history-branches', 'pressure'],
  ['compactions', 'supervision'],
  ['store-history', 'roles', 'nested-steering'],
  ['agent-activity', 'agent-branches', 'capacity', 'session'],
];

const [suite, shard, mode, ...extra] = process.argv.slice(2);
const mutations = suite === 'controls';
const groups = mutations ? controls : scenarios;
const validShard = (/^[1-9]$/.test(shard) && Number(shard) <= groups.length) || (mutations && shard === 'all');
const validMode = mode === undefined || mode === '--changed' || (!mutations && mode === '--prove');
if ((!mutations && suite !== 'scenarios') || !validShard || !validMode || extra.length)
  throw Error('Expected scenarios 1..8 [--prove | --changed] or controls 1..6|all [--changed]');
if (mode === '--changed' && process.env.CHANGED === undefined) throw Error('--changed requires CHANGED');
const paths = new Set(process.env.CHANGED?.split('\n'));
function selected(name) {
  if (mode !== '--changed') return mutations || mode === '--prove';
  return paths.has(`extcheck/${name}.ts`) || paths.has(`extcheck/controls/${name}.mjs`);
}

const { regular } = await import('./slow.mjs');
const names = mutations ? readdirSync('extcheck/controls').map(file => file.replace(/\.mjs$/, '')) : regular;
if (mutations && names.some(name => !regular.includes(name)))
  throw Error('Hosted controls require regular scenarios. Keep slow scenarios on the benchmark host.');
if (!names.length) throw Error(`No ${suite} found`);
let next = 0;
const batch = names.sort().filter(name => {
  const pinned = groups.findIndex(group => group.includes(name));
  const index = pinned >= 0 ? pinned : next++ % (mutations ? 6 : 5);
  return shard === 'all' || index + 1 === Number(shard);
});

function run(command, args, cwd) {
  const result = spawnSync(command, args, { cwd, stdio: 'inherit' });
  if (result.error) throw result.error;
  if (result.status !== 0) process.exitCode = result.status ?? 1;
}
function check(args) {
  const pi = process.env.PI_CLI;
  run('pi-extcheck', ['.', ...(pi ? ['--pi', pi] : []), ...args], '../compiled');
}

if (mutations) {
  const tests = batch.filter(selected);
  if (tests.length) run(process.execPath, ['extcheck/controls.mjs', ...tests]);
  else console.log('No matching controls.');
} else {
  // Explicit --scenario skips the standard package check. Run it once.
  if (shard === '1') check(['--standard-only']);
  for (const [prove, tests] of Map.groupBy(batch, selected)) {
    check([...tests.flatMap(name => ['--scenario', name]), ...(prove ? ['--prove'] : [])]);
  }
}
