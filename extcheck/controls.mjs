// Do the scenarios notice the regressions they were written for? Each control breaks one line in a
// copy of the package. Its scenario must then fail for the expected reason.
//   node extcheck/controls.mjs [--check] [SCENARIO... | --part long|rest]
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { missedFinding } from './lib/control.mjs';

const root = join(import.meta.dirname, '..'), pi = process.env.PI_CLI;
// Below the package, a copy finds the same node_modules as the package does.
const scratch = join(root, '.cache');
const PACKAGE = ['package.json', 'extensions', 'src', 'extcheck', 'test/events']; // One scenario shares a fixture with the tests.
const TIMEOUT_MS = 600_000;
const known = readdirSync(join(root, 'extcheck/controls')).map(file => file.replace(/\.mjs$/, ''));
const checkOnly = process.argv[2] === '--check';
const selected = process.argv.slice(checkOnly ? 3 : 2);
let names = selected.length ? selected : known;
if (selected[0] === '--part') {
  // These four accounted for about half of hosted control time. New groups go in the other half.
  const long = ['compactions', 'store-history', 'swarm', 'system-growth'];
  const rest = known.filter(name => !long.includes(name));
  assert.deepEqual([...long, ...rest].sort(), known.toSorted(), 'CI must run every control group exactly once');
  if (selected.length !== 2 || !['long', 'rest'].includes(selected[1])) throw Error('Expected --part long or --part rest');
  names = selected[1] === 'long' ? long : rest;
}
if (!names.length) throw Error('No controls found');
const unknown = names.filter(name => !known.includes(name));
if (unknown.length) throw Error(`No controls for ${unknown.join(', ')}. There are: ${known.join(', ')}`);

function mutated(root, scenario, { file, from, to, breaks }) {
  const text = readFileSync(join(root, file), 'utf8');
  const found = from === to ? 0 : text.split(from).length - 1;
  if (found !== 1) throw Error(`${scenario}: ${breaks}: expected one edit in ${file}, found ${found}. Update the control.`);
  return text.replace(from, () => to);
}

// Catch stale mutations before spending minutes running unrelated scenarios.
const groups = [];
let edits = 0;
for (const scenario of names) {
  const { default: controls } = await import(`./controls/${scenario}.mjs`);
  if (!controls.length) throw Error(`No controls for ${scenario}`);
  for (const control of controls) mutated(root, scenario, control);
  edits += controls.length;
  groups.push({ scenario, controls });
}
if (checkOnly) {
  console.log(`Checked ${edits} control edits. No scenarios run.`);
  process.exit(0);
}

/** Why the control failed, or nothing if the scenario noticed. */
function missed(scenario, control) {
  const { file } = control;
  const copy = mkdtempSync(join(scratch, 'control-'));
  try {
    // The scenarios too: some of them name the package they belong to.
    for (const name of PACKAGE) if (existsSync(join(root, name))) cpSync(join(root, name), join(copy, name), { recursive: true });
    writeFileSync(join(copy, file), mutated(copy, scenario, control));
    const run = spawnSync('pi-extcheck', [copy, '--scenario', scenario, '--json', ...(pi ? ['--pi', pi] : [])], {
      encoding: 'utf8', maxBuffer: 2 ** 28, timeout: TIMEOUT_MS });
    if (run.error?.code === 'ETIMEDOUT') return `no result after ${TIMEOUT_MS / 60_000} minutes`;
    if (run.error) throw run.error;
    if (run.signal) throw Error(`pi-extcheck was stopped by ${run.signal}`);
    if (run.status !== 1 && run.status !== 2) return run.status ? `the check itself failed: ${run.stderr.slice(-1000)}` : 'the scenario passed';
    if (!run.stdout.trim()) return `no report from pi-extcheck: ${run.stderr.slice(-1000)}`;
    return missedFinding(scenario, control, JSON.parse(run.stdout).findings);
  } finally { rmSync(copy, { recursive: true, force: true }); }
}

mkdirSync(scratch, { recursive: true });
let failed = 0;
for (const { scenario, controls } of groups) {
  console.log(`Checking ${scenario} (node extcheck/controls.mjs ${scenario})`);
  for (const control of controls) {
    const start = performance.now();
    const problem = missed(scenario, control);
    const elapsed = ((performance.now() - start) / 1000).toFixed(1);
    console.log(`${problem ? '✖' : '✔'} ${scenario}: ${control.breaks} (${elapsed}s)${problem ? `\n    ${problem.replaceAll('\n', '\n    ')}` : ''}`);
    if (problem) failed++;
  }
}
process.exitCode = failed ? 1 : 0;
