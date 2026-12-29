// node benchmarks/prefix-summary.mjs [commit with published results]
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';

const revision = process.argv[2] || 'HEAD';
function first(program, ...args) {
  const output = execFileSync(program, args, { cwd: import.meta.dirname, encoding: 'utf8' });
  return JSON.parse(output.split('\n', 1)[0]);
}

function measure(codeMode) {
  const current = first(process.execPath, 'prefix.mjs', ...(codeMode ? [] : ['--no-codemode']));
  assert(current.initialExtraBytes);
  const published = first('git', 'show', `${revision}:benchmarks/results/prompt${codeMode ? '' : '-off'}.jsonl`);
  for (const row of [current, published]) {
    assert.equal(row.codeMode, codeMode);
    assert.equal(row.stock.previousInputItems, 0);
    assert.equal(row.extraInputBytes, row.all.inputBytes - row.stock.inputBytes);
  }
  return [current, published.model === current.model ? published : undefined];
}

const modes = [measure(true), measure(false)];
const signed = n => n > 0 ? `+${n}` : String(n);
function report(label, value) {
  const cells = modes.flatMap(([now, then]) => {
    const n = value(now), previous = then && value(then);
    return [signed(n), previous === undefined ? '—' : signed(n - previous)];
  });
  console.log(`| ${label} | ${cells.join(' | ')} |`);
}

console.log(`## Initial context above stock Pi

UTF-8 bytes in the first Codex input JSON, not tokens. Changes compare the extra bytes with the published results in \`${revision.slice(0, 8)}\`. A dash means no comparable measurement.

| Extra bytes | Code Mode on | Change | Code Mode off | Change |
| --- | ---: | ---: | ---: | ---: |`);
report('**Total**', row => row.extraInputBytes);
report('Developer prompt', row => row.initialExtraBytes?.prompt);
report('Tool declarations', row => row.initialExtraBytes?.declarations);
const names = new Set(modes.flat().flatMap(row => Object.keys(row?.initialExtraBytes?.tools ?? {})));
for (const name of [...names].sort()) {
  report(`\`${name}\``, row => row.initialExtraBytes && (row.initialExtraBytes.tools[name] ?? 0));
}
