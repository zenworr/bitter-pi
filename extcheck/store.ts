import { latest } from './lib/turn.ts';
import { deepStrictEqual } from 'node:assert';
import { contentText } from '@earendil-works/pi-ai';
import type { Scenario } from 'pi-extcheck';

const initial = { '🔑': 0, drop: 'temporary', keep: false };
const updated = { '🔑': { notes: ['Révision\n"🌱"', null] }, add: [1, 2, 3] };
const byKey = (a: { key: string }, b: { key: string }) => a.key.localeCompare(b.key);
const listing = (values: object) => Object.entries(values).map(([key, value]) => ({
  key, chars: key.length + JSON.stringify(value).length,
})).sort(byKey);

// Ask after staging writes: the listing should still describe the previous commit.
const steps = [
  { writes: initial, expected: [] },
  { writes: updated, remove: 'drop', expected: listing(initial) },
  { writes: {}, expected: listing({ keep: false, ...updated }) },
];

export default {
  session: 'lib/branch.mjs', // The sibling branch has a committed key; this one starts empty.
  pi: { settings: { defaultTools: ['+codemode'] }, extensions: ['builtin:codemode'] },
  model({ messages, tools }, t) {
    const last = latest(messages);
    // The request counter resets on restart, but committed tool results survive.
    const index = messages.filter(m => m.role === 'toolResult').length;
    if (last.role === 'toolResult') {
      t.check(last.toolName === 'codemode' && !last.isError, 'Code Mode completed');
      const rows = JSON.parse(contentText(last.content).split('listing:').at(-1)!);
      deepStrictEqual(rows.sort(byKey), steps[index - 1].expected);
      if (index === 2) return t.reply('Store changes committed.');
      if (index === 3) return t.reply('Resumed store verified.');
    }
    t.check(!tools.some(tool => tool.name === 'store_keys'), 'store_keys is only exposed inside Code Mode');
    const { writes, remove } = steps[index];
    return t.call('codemode', { code: `
      for (const [key, value] of Object.entries(${JSON.stringify(writes)})) store(key, value);
      ${remove ? `store(${JSON.stringify(remove)}, undefined);` : ''}
      const rows = await tools.store_keys();
      return 'listing:' + JSON.stringify(rows);` });
  },
  run: [async t => {
    await t.prompt('Save and revise the notes');
    await t.sees(/Store changes committed/);
  }, async t => {
    await t.prompt('Check the saved notes');
    await t.sees(/Resumed store verified/);
  }],
} satisfies Scenario;
