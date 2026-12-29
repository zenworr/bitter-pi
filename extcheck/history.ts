import { latest } from './lib/turn.ts';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { contentText } from '@earendil-works/pi-ai';
import type { Scenario } from 'pi-extcheck';

let path = '', identity = '', prefix = '', exportsSeen = 0;

export default {
  session: 'lib/branch.mjs',
  files: () => ({ 'project/before.txt': 'résumé 17', 'project/after.txt': 'revision 18' }),
  pi: { extensions: ['builtin:codemode'], settings: { defaultTools: ['+codemode'], compaction: { enabled: false, keepRecentTokens: 10 } } },
  model({ kind, turn, messages, systemPrompt }, t) {
    if (kind === 'other') return 'Summary without the evidence.';
    if (turn === 1) return t.call('read', { path: 'before.txt' });
    if (turn === 4) return 'Ready for compaction.';
    if (turn === 5) {
      t.check(systemPrompt.includes('transcript of this conversation branch'), 'missing branch history capability');
      t.check(JSON.stringify(messages).includes('The history tool includes'), 'missing history reminder after compaction');
      t.check(!JSON.stringify(messages).includes('résumé 17'), 'first result still in model context');
      return t.call('read', { path: 'after.txt' });
    }
    if (turn === 2 || turn === 6) return t.call('history', {});

    const last = latest(messages);
    if (turn === 9) {
      const nested = JSON.parse(last.content.at(-1).text);
      t.check(nested.path === path && existsSync(nested.path), 'script path must stay readable and shared until run end');
      const raw = readFileSync(nested.path, 'utf8');
      t.check(raw.startsWith(prefix) && raw.length > prefix.length && raw.trimEnd().split('\n').length === nested.count, 'script refresh lost rows or returned a stale count');
      return 'Refresh checked.';
    }
    t.check(last.toolName === 'history' && !last.isError, 'missing history result');
    const view = JSON.parse(contentText(last.content));
    const stat = statSync(view.path, { bigint: true }), raw = readFileSync(view.path, 'utf8');
    // A new file can get the inode of one just deleted.
    const file = `${stat.ino} ${stat.birthtimeNs}`;
    const rows = raw.trimEnd().split('\n').map(line => JSON.parse(line));
    t.check(!(stat.mode & 0o222n) && rows.length === view.count, 'read-only JSONL and exact count');
    t.check(raw.startsWith(prefix) && raw.length > prefix.length, 'transcript did not extend the earlier export');
    t.check(!identity || file === identity, 'rebuilt instead of reusing the export');
    t.check(turn === 8 ? path === view.path : path !== view.path, 'wrong export path lifetime');
    path = view.path;
    identity = file;
    prefix = raw;
    exportsSeen++;

    t.check(rows[1].text === 'selected revision' && !/(discarded|removed) revision/.test(raw), 'wrong branch');
    const evidence = rows.filter(row => row.tool === 'read' || row.role === 'compaction');
    function pair(i: number, file: string, text: string) {
      const call = evidence[i], result = evidence[i + 1];
      t.check(call.role === 'toolCall' && call.arguments.path === file && result.role === 'toolResult' &&
        call.callId && call.callId === result.callId && !result.error && result.text === text, `bad evidence for ${file}`);
    }
    pair(0, 'before.txt', 'résumé 17');
    t.check(evidence.length === (turn === 3 ? 2 : 5), 'missing or duplicated evidence');
    if (turn === 3) return 'First export checked.';
    t.check(evidence[2].method === 'text' && evidence[2].tokensBefore > 0 && !raw.includes('Summary without the evidence.'), 'bad cut');
    pair(3, 'after.txt', 'revision 18');
    if (turn === 7) return t.call('history', {});
    const previous = rows.at(-2);
    t.check(previous.tool === 'history' && previous.role === 'toolResult' && JSON.parse(previous.text).path === path &&
      rows.at(-1).tool === 'history' && rows.at(-1).role === 'toolCall', 'refresh omitted the last history exchange');
    return t.call('codemode', { code: `
      const view = await tools.history({});
      const first = await tools.read({ path: view.path, limit: 1 });
      if (!first.includes('Which revision?')) throw Error('missing branch root');
      return view;` });
  },
  async run(t) {
    await t.prompt('Check the old revision');
    t.check(exportsSeen === 1 && !existsSync(path), 'first path should expire at run end');
    await t.prompt('Prepare to summarize');
    await t.prompt('/compact');
    await t.sees(/[Cc]ompacted/);
    await t.prompt('Check the new revision and refresh');
    t.check(exportsSeen === 3 && !existsSync(path), 'refreshed path should expire at run end');
  },
} satisfies Scenario;
