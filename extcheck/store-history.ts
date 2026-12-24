import type { Limit, Scenario } from 'pi-extcheck';
import { heap, same, saved, scripts } from './lib/store-scripts.ts';

const { model, script } = scripts();

const limits: Record<string, Limit> = {
  'listing ms': { max: 60, why: 'one walk over 72,000 entries. The script around it takes several times as long' },
  'heap growth MiB': { max: 8, why: 'a finished listing leaves nothing behind' },
};

// A listing walks the branch once, so its time grows with the history. This has an absolute limit at a
// long history. test/store checks that there is only one walk.
export default {
  sizes: [72_000],
  session: 'lib/store-history.mjs',
  pi: { settings: { defaultTools: ['+codemode'], compaction: { enabled: false } }, extensions: ['builtin:codemode'] },
  limits,
  model,
  async run(t) {
    const { main } = saved(t), times: number[] = [];
    same(await script(t, 'return await tools.store_keys();'), main.values);
    const before = await heap(t);
    await t.typing('typing while it lists', async () => {
      for (let i = 0; i < 5; i++) {
        const { rows, ms } = await script(t, `
          const listings = [];
          const from = Date.now();
          for (let i = 0; i < 20; i++) listings.push(await tools.store_keys());
          const ms = (Date.now() - from) / 20;
          if (listings.length !== 20 || new Set(listings.map(rows => JSON.stringify(rows))).size !== 1) throw Error('the listings differ');
          return { rows: listings[0], ms };`);
        same(rows, main.values);
        times.push(ms);
      }
    });
    t.value('listing ms', times.toSorted((a, b) => a - b)[2]);
    t.value('heap growth MiB', await heap(t) - before);
    await t.typing('typing afterwards', () => t.sleep(1500));
  },
} satisfies Scenario;
