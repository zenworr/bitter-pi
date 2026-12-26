import { isInput } from './turn.ts';
// Saved sessions change between exports, and every second export uses another profile that links
// to them. The live session isn't among them: it changes on every turn, so nothing could be reused.
// Only the calls are timed, not the comparison of their rows.
import { deepStrictEqual } from 'node:assert/strict';
import { appendFileSync, linkSync, mkdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { contentText } from '@earendil-works/pi-ai';
import type { Limit, Scenario, Tools } from 'pi-extcheck';

interface Options { sizes: [number, number]; limits: Record<string, Limit>; slow?: boolean; timeout?: number }
const ROUNDS = 12, timestamp = '2026-03-01T12:00:00Z';
const lines = (...records: object[]) => records.map(r => JSON.stringify({ timestamp, ...r }) + '\n').join('');
const user = (id: string, content: string) => ({ type: 'message', id, message: { role: 'user', content } });
// Most of a session is tool output, which this export leaves out.
const output = 'checked offsets and labels\n'.repeat(1200);

export function archiveChurn(options: Options): Scenario {
  const saved = new Map<string, string[]>(); // Expected prose by session, including row identity.
  const host = hostname();
  const row = (id: string, entry: string, role: string, text: string) => `${host}:pi:${id} pi ${timestamp} ${entry} ${role} ${text}`;
  let home: string | undefined, exports = 0, asked = 0, ms = 0, stamps: string[] = [];
  const kept = (t: Tools, n: number) => `${t.project}/kept-${n}.jsonl`;
  const file = (t: Tools, id: string) => `${t.project}/saved/${id}.jsonl`;

  function create(t: Tools, id: string) {
    writeFileSync(file(t, id), lines({ type: 'session', id }, user('q', `${id} résumé`),
      { type: 'message', id: 'c', message: { role: 'assistant', content: [{ type: 'toolCall', id: 'c', name: 'read', arguments: {} }] } },
      { type: 'message', id: 'r', message: { role: 'toolResult', toolCallId: 'c', toolName: 'read', content: output } },
      { type: 'message', id: 'a', message: { role: 'assistant', content: `${id} done` } }));
    saved.set(id, [row(id, 'q', 'user', `${id} résumé`), row(id, 'a', 'assistant', `${id} done`)]);
  }
  function change(t: Tools, i: number) {
    const add = (id: string, ...records: object[]) => appendFileSync(file(t, id), lines(...records));
    const at = (n: number) => `s${n * ROUNDS + i}`;
    add(at(0), user('more', `round ${i}`));
    saved.get(at(0))!.push(row(at(0), 'more', 'user', `round ${i}`));
    add(at(1), { type: 'context_edit', id: 'e', targetId: 'q', replacement: null });
    saved.get(at(1))!.shift();
    add(at(2), { type: 'session_info', id: 'n', name: 'Private' });
    saved.delete(at(2));
    rmSync(file(t, at(3)));
    saved.delete(at(3));
    create(t, `new${i}`);
  }
  function verify(t: Tools, what: string) {
    const rows = readFileSync(kept(t, exports), 'utf8').trimEnd().split('\n').map(line => JSON.parse(line));
    const found = rows.map(r => `${r.session} ${r.source} ${r.timestamp} ${r.id} ${r.role} ${r.text}`).sort();
    const expected = [...saved.values()].flat().sort();
    t.check(found.length === expected.length, `${what}: ${found.length} rows, not ${expected.length}`);
    deepStrictEqual(found, expected, what);
    rmSync(kept(t, exports));
  }

  return {
    grows: 'the number of saved sessions in other projects',
    session: 0,
    pi: { env: {
      PI_CODING_AGENT_SESSION_DIR: '', CLAUDE_CONFIG_DIR: '$PROJECT/claude', CODEX_HOME: '$PROJECT/codex',
      XDG_CONFIG_HOME: '$PROJECT', XDG_CACHE_HOME: '$PROJECT/cache', XDG_DATA_HOME: '$PROJECT/data',
    } },
    ...options,
    files: () => ({ 'project/pi-global-memory/exclude.json': JSON.stringify({ labels: ['private'] }) }),
    model({ messages }, t) {
      messages = messages.filter(isInput);
      const last = messages.at(-1);
      if (last.role === 'user') {
        home = process.env.PI_CODING_AGENT_DIR;
        process.env.PI_CODING_AGENT_DIR = `${t.project}/profile-${exports % 2}`;
        asked = performance.now();
        return [t.call('archive', {}), t.call('archive', {})];
      }
      process.env.PI_CODING_AGENT_DIR = home;
      ms = performance.now() - asked;
      const views = messages.slice(-2).map(m => JSON.parse(contentText(m.content)));
      const count = [...saved.values()].reduce((n, texts) => n + texts.length, 0);
      t.check(views.every(v => v.count === count), `export ${exports}: expected ${count} rows`);
      stamps = views.map(({ path }) => { const s = statSync(path, { bigint: true }); return `${s.ino}:${s.mtimeNs}`; });
      t.check(stamps[0] === stamps[1], 'simultaneous exports differ');
      linkSync(views[0].path, kept(t, ++exports));
      return 'Exported.';
    },
    async run(t) {
      t.check(process.env.PI_CODING_AGENT_DIR, 'the profile is set in the environment');
      mkdirSync(`${t.project}/saved`);
      for (const n of [0, 1]) {
        mkdirSync(`${t.project}/profile-${n}`);
        symlinkSync('../saved', `${t.project}/profile-${n}/sessions`);
      }
      for (let i = 0; i < t.size; i++) create(t, `s${i}`);
      async function ask(what: string) {
        await t.prompt('Export the sessions');
        verify(t, what);
        return ms;
      }
      const cold = await ask('first export'), [before] = stamps;
      const unchanged = await ask('other profile');
      t.check(stamps[0] === before, 'the other profile rebuilt the cache');
      const times: number[] = [];
      for (let i = 0; i < ROUNDS; i++) {
        change(t, i);
        times.push(await ask(`round ${i}`));
      }
      const median = (a: number[]) => a.toSorted((x, y) => x - y)[a.length >> 1];
      const warm = median(times);
      const [last] = stamps;
      const after = await ask('after churn');
      t.check(stamps[0] === last, 'the cache was rebuilt after churn');
      t.value('unchanged export ms', unchanged);
      t.value('unchanged after churn ms', after);
      t.value('refresh drift ms', median(times.slice(-4)) - median(times.slice(0, 4)));
      t.value('first export ms', cold);
      t.value('export after changes ms', warm);
      t.value('export after changes, % of the first', 100 * warm / cold);
    },
  };
}
