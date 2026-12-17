// Offline only. Measure wall time of actual Code Mode calls separately from the whole synthetic turn.
import { setImmediate as tick } from 'node:timers/promises';
import { fixture, user, result } from '../test/history/history-fixture.mjs';
import { historyFiles } from '../src/history/index.ts';
import assert from 'node:assert/strict';
const n = Number(process.argv[2] || 24000),
  size = Number(process.argv[3] || 4096),
  runs = Number(process.argv[4] || 3);
const mixed = process.argv[5] === 'mixed';
let bytes = 0;
const f = await fixture((sm) => {
  sm.appendMessage(user('target: BLUE-FINCH-23'));
  for (let i = 1; i < n; i++) {
    const filler = mixed && i % 3 === 0 ? 'foo bar "東京"\n🦊 α\t' : 'foo bar baz ';
    const text =
      i % 10
        ? `${i}: ` + filler.repeat(Math.ceil(size / filler.length)).slice(0, size) + 'end'
        : `Request #${i}`;
    bytes += Buffer.byteLength(text);
    sm.appendMessage(i % 10 ? result('read', text, 'read' + i) : user(text));
  }
});
const summary = (values) =>
  Math.round(values.toSorted((a, b) => a - b)[Math.floor(values.length / 2)] * 10) / 10;
async function measure(label, fn, expected, repetitions = runs) {
  const times = [],
    total = [],
    gaps = [],
    mem = [];
  let calls;
  for (let i = 0; i < repetitions; i++) {
    await tick();
    let prev = performance.now(),
      max = 0,
      base = process.memoryUsage.rss(),
      rss = base;
    function sample() {
      const now = performance.now();
      max = Math.max(max, now - prev);
      prev = now;
      rss = Math.max(rss, process.memoryUsage.rss());
    }
    const timer = setInterval(sample, 2);
    const start = performance.now();
    let r;
    try {
      r = await fn();
    } finally {
      clearInterval(timer);
      sample();
    }
    const ms = performance.now() - start;
    assert.match(r.text, expected);
    calls = r.calls;
    times.push(r.elapsed ?? ms);
    total.push(ms);
    gaps.push(max);
    mem.push((rss - base) / 1048576);
  }
  console.log(
    JSON.stringify({
      label,
      ms: summary(times),
      wholeTurnMs: summary(total),
      calls,
      peakGapMs: summary(gaps),
      rssGrowthMiB: summary(mem),
    }),
  );
}
try {
  console.log({ entries: n, textMB: Math.round(bytes / 1000000), runs, mixed });
  const cache = historyFiles();
  const rows = n + 1; // The fixture appends one compaction after the messages.
  async function getFile(cold, extra = 0) {
    if (cold) await cache.reset();
    cache.start('bench');
    const { count } = await cache.get('bench', f.sm);
    await cache.close('bench');
    assert.equal(count, rows + extra);
    return { text: String(count) };
  }
  try {
    const unchanged = new RegExp('^' + rows + '$');
    await measure('cold file only', () => getFile(true), unchanged);
    await measure('warm file only', () => getFile(false), unchanged);
    let appended = 0;
    await measure(
      'append 4 KiB and release',
      () => {
        f.sm.appendMessage(user('x'.repeat(4096)));
        return getFile(false, ++appended);
      },
      /^\d+$/,
    );
  } finally {
    await cache.reset();
  }
  await measure('cold code mode', () => f.run('return 42'), /42/, 1);
  await measure('empty code mode', () => f.run('return 42'), /42/);
  const request = 'return (await tools.history({})).count > ' + rows;
  // The current script is itself in history. Build needles at runtime so we don't count our own code.
  const search = `const {path}=await tools.history({});const r=await tools.bash({command:'rg -F -c BLUE-'+'FINCH '+JSON.stringify(path)});return [r.exit_code,Number(r.output)]`;
  async function cold(code) {
    await f.session.extensionRunner.emit({
      type: 'session_tree',
      oldLeafId: f.sm.getLeafId(),
      newLeafId: f.sm.getLeafId(),
    });
    return f.run(code);
  }
  await measure('cold export in Code Mode', () => cold(request), /true/);
  await measure('warm export in Code Mode', () => f.run(request), /true/);
  await measure('cold export + rg', () => cold(search), /\[0,1\]/);
  await measure('warm export + rg', () => f.run(search), /\[0,1\]/);
  await measure(
    'warm export + 3 rg',
    () =>
      f.run(
        `const {path}=await tools.history({}); const counts=await Promise.all(['BLUE-'+'FINCH','Request'+' #','foo'+' bar'].map(async word=>Number((await tools.bash({command:'rg -F -c '+JSON.stringify(word)+' '+JSON.stringify(path)})).output)));return counts`,
      ),
    new RegExp('\\[1,' + (Math.ceil(n / 10) - 1) + ',' + (n - Math.ceil(n / 10)) + '\\]'),
  );
} finally {
  await f.close();
}
