import { readFileSync, writeFileSync } from 'node:fs';
import type { Limit, Scenario, Tools } from 'pi-extcheck';
import { value } from './store-session.mjs';
import { digest, lengths, same, saved, scripts, type Row, type Values } from './store-scripts.ts';

const list = 'return await tools.store_keys();';
const median = (times: number[]) => times.toSorted((a, b) => a - b)[times.length >> 1];
const leaf = (t: Tools) => JSON.parse(readFileSync(t.session, 'utf8').trimEnd().split('\n').at(-1)!).id;

const limits: Record<string, Limit> = {
  'listing ms': { max: 40, why: 'it replays 5,120 commits over 12,000 entries' },
  'listing drift ms': { max: 8, why: 'a few hundred more commits barely change the work' },
};

/** Scripts change the store `rounds` times, on two branches, across a failed script and a restart. */
export function churn(rounds: number, options: Partial<Scenario> = {}): Scenario {
  const { model, script, failingScript } = scripts();
  return {
  // Hundreds of keys and commits are a busy session. This has ten times the commits.
  grows: 'stored keys, with eight commits for each, in the same length of history',
  sizes: [16, 640],
  session: 'lib/store-commits.mjs',
  pi: { settings: { defaultTools: ['+codemode'], compaction: { enabled: false } }, extensions: ['builtin:codemode', 'lib/store-branch.ts'] },
  limits,
  model,
  run: [async t => {
    const { main, sibling } = saved(t), values = main.values;
    // Pi's own load() has to agree with every length.
    const check = await script(t, `return (await tools.store_keys()).map(({ key, chars }) => ({ key, chars, loaded: load(key) === undefined ? null : key.length + JSON.stringify(load(key)).length }));`);
    t.check(check.every((row: Row & { loaded: number | null }) => row.chars === row.loaded), 'the listing disagrees with load()');
    same(check.map(({ key, chars }: Row) => ({ key, chars })), values);

    // Alternate between branches that both keep changing.
    let here = main.leaf, there = sibling.leaf;
    for (let i = 0; i < 3; i++) {
      await t.prompt(`/branch-to ${there}`);
      same(await script(t, `store('side-${i}', ${i}); store('key-0', 'side ${i}'); ${list}`), sibling.values);
      Object.assign(sibling.values, { [`side-${i}`]: i, 'key-0': `side ${i}` });
      there = leaf(t);
      await t.prompt(`/branch-to ${here}`);
      same(await script(t, `store('turn', ${i}); ${list}`), values);
      values.turn = i;
      here = leaf(t);
    }
    // Only a script that succeeds commits.
    const error = await failingScript(t, `store('abandoned', 1); store('key-0', undefined); await tools.store_keys(); throw Error('stop here');`);
    t.check(error.includes('stop here'), `expected the script to fail: ${error.slice(0, 200)}`);

    // Each script changes five keys, moves the deleted one along and sees the previous commit, however often it asks.
    let revision = 1e6;
    const times: number[] = [], quarter = rounds >> 2;
    async function round(i: number) {
      const changes: Values = {}, gone = `key-${i % t.size}`;
      for (let k = 1; k <= 5; k++) changes[`key-${(i + k) % t.size}`] = value((i + k) % t.size, revision + k);
      // Build the values in the script. Pi would have to draw them as source code otherwise.
      const { rows, ms } = await script(t, `
        const value = ${value};
        for (let k = 1; k <= 5; k++) store('key-' + (${i} + k) % ${t.size}, value((${i} + k) % ${t.size}, ${revision} + k));
        store('${gone}', undefined);
        const from = Date.now(), all = await Promise.all(Array.from({ length: 10 }, () => tools.store_keys())), ms = (Date.now() - from) / 10;
        if (new Set(all.map(rows => JSON.stringify(rows))).size !== 1) throw Error('the listings differ');
        return { rows: ${i % 20 === 0} ? all[0] : (${digest})(all[0]), ms };`);
      // Read a whole listing now and then. Drawing hundreds of them is work for Pi, not for Store.
      if (i % 20 === 0) same(rows, values);
      else t.check(rows === digest(lengths(values)), `round ${i} did not list the previous commit`);
      revision += 5;
      Object.assign(values, changes);
      delete values[gone];
      times.push(ms);
    }
    for (let i = 0; i < 5; i++) await round(i);
    times.length = 0;
    await t.typing('typing while scripts commit', async () => { for (let i = 5; i < rounds + 5; i++) await round(i); });
    t.value('listing ms', median(times));
    t.value('listing drift ms', median(times.slice(-quarter)) - median(times.slice(0, quarter)));
    await t.typing('typing afterwards', () => t.sleep(1500));
    writeFileSync('expected.json', JSON.stringify(values));
  }, async t => {
    same(await script(t, list), JSON.parse(readFileSync('expected.json', 'utf8')));
  }],
  ...options,
  };
}
