import { writeFileSync } from 'node:fs';
import { fauxAssistantMessage as reply } from '@earendil-works/pi-ai';
import { SessionManager } from '@earendil-works/pi-coding-agent';

// Values as scripts leave them: mostly IDs and cursors, some reports. All fit Pi's 1 MiB store.
export function value(i, revision) {
  const size = i % 40 === 7 ? 40_000 : i % 8 === 3 ? 1200 : i % 3 ? 24 : 160;
  return { id: `item-${i}`, revision, note: 'Révision "🌱"\n'.repeat(Math.ceil(size / 14)).slice(0, size) };
}

/**
 * Write a session with `entries` on its branch, `commits` of them store writes over `keys` keys. Keep a ledger of
 * what should be stored while writing, instead of deriving it from the session the way Pi and the extension do.
 */
export function createSession(file, { entries, commits, keys }) {
  const header = SessionManager.inMemory(process.cwd()).getHeader(), rows = [JSON.stringify(header)];
  const every = Math.floor(entries / commits), ledger = new Map();
  let parentId = null, revision = 0, sibling;
  function add(entry) {
    const id = `n${rows.length.toString(36)}`;
    rows.push(JSON.stringify({ id, parentId, timestamp: new Date(Date.UTC(2026, 0, 1) + rows.length).toISOString(), ...entry }));
    return parentId = id;
  }
  const custom = (customType, data) => add({ type: 'custom', customType, data });
  function commit(changes, dropped = [], store = ledger) {
    for (const key of dropped) store.delete(key);
    for (const [key, v] of Object.entries(changes)) store.set(key, v);
    return custom('codemode-store', { set: changes, delete: dropped });
  }
  function fork() {
    const back = parentId, store = new Map(ledger);
    commit({ 'key-0': 'sibling', 'only-sibling': true }, ['key-1'], store);
    sibling = { leaf: add({ type: 'message', message: { ...reply('Sibling answer'), timestamp: 1 } }), store };
    parentId = back;
  }

  for (let n = 0, saved = 0; n < entries; n++) {
    if (n % every === every - 1 && saved < commits) {
      // Fill the store first, then revise it. Deleted keys return in a later commit.
      const width = Math.ceil(keys / commits * 2), first = saved * width, changes = {};
      for (let i = first; i < first + width; i++) changes[`key-${i % keys}`] = value(i % keys, ++revision);
      const gone = `key-${(first + (keys >> 1)) % keys}`;
      commit(changes, saved % 5 === 4 && !(gone in changes) ? [gone] : []);
      if (++saved === Math.ceil(commits * 0.6)) fork();
    } else if (n % 997 === 500) custom('fixture:observation', { set: { 'not-a-store-key': true }, delete: [] });
    else if (n % 4001 === 2000) custom('codemode-store', { set: { 'invalid-write': true }, delete: [1] });
    else if (n === entries - 12) add({ type: 'compaction', firstKeptEntryId: parentId, tokensBefore: 90000, summary: 'Checked earlier items.' });
    else add({ type: 'message', message: n % 2
      ? { ...reply(`Checked item ${n}. ${'offsets and labels match; '.repeat(n % 9)}`), timestamp: 1 }
      : { role: 'user', content: `Check item ${n}`, timestamp: 1 } });
  }
  const main = parentId;
  // Pi opens the last entry in the file. Keep it on the main branch.
  writeFileSync(file, rows.join('\n') + '\n');
  writeFileSync('store.json', JSON.stringify({
    main: { leaf: main, values: Object.fromEntries(ledger) },
    sibling: { leaf: sibling.leaf, values: Object.fromEntries(sibling.store) },
  }));
}
