import { existsSync, readFileSync, statSync } from 'node:fs';
import { contentText } from '@earendil-works/pi-ai';
import { estimateTokens } from '@earendil-works/pi-coding-agent';
import type { Scenario } from 'pi-extcheck';
import { latest } from './lib/turn.ts';

const count = 2500;
let path = '';

export default {
  session: 0,
  pi: {
    extensions: ['builtin:codemode', 'builtin:tool-search'],
    settings: { defaultTools: ['+codemode', '+tool_search'], compaction: { enabled: true } },
  },
  model({ turn, kind, messages, tools }, t) {
    t.check(kind !== 'other', 'listing triggered compaction');
    if (turn === 1) return t.call('codemode', { code: `for (let i = 0; i < ${count}; i++) store('item-' + i, i); return 'done';` });
    if (turn === 2) return t.call('tool_search', { query: 'store_keys' });
    if (turn === 3) {
      t.check(tools.some(tool => tool.name === 'store_keys'), 'tool search did not expose a direct listing');
      return t.call('store_keys', {});
    }
    const last = latest(messages);
    t.check(last.toolName === 'store_keys' && estimateTokens(last) < 500, 'large listing leaked into context');
    const view = JSON.parse(contentText(last.content));
    path = view.path;
    t.check(path && view.count === count && !(statSync(path).mode & 0o222), 'missing read-only store export or wrong count');
    const rows = readFileSync(path, 'utf8').trimEnd().split('\n').map(line => JSON.parse(line));
    t.check(rows.length === count && rows.every(({ key, chars }, i) => key === `item-${i}` && chars === key.length + String(i).length), 'missing, reordered or miscounted store entries');
    t.check(view.preview?.length && JSON.stringify(view.preview) === JSON.stringify(rows.slice(0, view.preview.length)), 'preview must match the first entries');
    return 'Listing checked.';
  },
  async run(t) {
    await t.prompt('Save and list the keys.');
    t.check(path && !existsSync(path), 'store export must expire at run end');
  },
} satisfies Scenario;
