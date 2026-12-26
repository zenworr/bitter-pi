import { isInput } from './turn.ts';
// Switch between two branches of a long conversation. Each visit exports it twice within a run,
// then twice more after another prompt. Only the calls are timed, not the check of their rows.
import { deepStrictEqual } from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { contentText } from '@earendil-works/pi-ai';
import type { Limit, Scenario, Tools } from 'pi-extcheck';

interface Options { sizes: [number, number]; limits: Record<string, Limit>; slow?: boolean; timeout?: number }
const VISITS = 8;
const output = 'checked offsets and labels\n'.repeat(40);

export function historyBranches(options: Options): Scenario {
  const prompts = { left: ['left-start'], right: ['right-start'] };
  const switched: number[] = [], extended: number[] = [];
  let side: 'left' | 'right' = 'left', home = '', asked = 0, fresh = true, exports = 0;
  let last: { path: string; raw: string } | undefined;

  function verify(t: Tools, { path, count }: { path: string; count: number }, extends_: boolean) {
    const raw = readFileSync(path, 'utf8'), rows = raw.trimEnd().split('\n').map(line => JSON.parse(line));
    t.check(rows.length === count, 'wrong History count');
    const trunk = Array.from({ length: t.size }, (_, i) => `trunk-${i}`);
    if (side === 'right') trunk.shift();
    const users = rows.filter(r => r.role === 'user').map(r => r.text);
    deepStrictEqual(users, [...trunk, ...prompts[side]], `wrong ${side} branch`);
    let pos = 0;
    for (let i = 0; i < t.size; i++) {
      if (i || side === 'left') pos++;
      const call = rows[pos++], result = rows[pos++], answer = rows[pos++];
      if (call.role !== 'toolCall' || call.tool !== 'read' || call.arguments.path !== `sample-${i}.txt` ||
          call.callId !== `call-${i}` || result.role !== 'toolResult' || result.tool !== 'read' ||
          result.callId !== call.callId || result.error !== false || result.text !== output ||
          answer.role !== 'assistant' || answer.text !== `Checked ${i}.`) throw Error(`wrong exchange ${i} on ${side}`);
    }
    const cut = rows[pos];
    t.check(cut.role === 'compaction' && cut.method === 'text' && cut.tokensBefore === 1000, 'wrong compaction');
    if (extends_) t.check(raw.startsWith(last!.raw) && raw.length > last!.raw.length, 'the export was not extended');
    last = { path, raw };
    exports++;
  }

  return {
    grows: 'the shared conversation before the branches split',
    session: 'lib/history-branches.mjs',
    accept: [{
      finding: `(session_tree): getBranch walks the whole branch, ${VISITS} times in all`,
      why: 'Agents reads the new branch once per switch to restore its records',
    }],
    ...options,
    pi: { extensions: ['lib/branch-command.ts'], settings: { cacheWarming: 'off', compaction: { enabled: false } } },
    model({ messages }, t) {
      messages = messages.filter(isInput);
      const m = messages.at(-1);
      const calls = messages.length - 1 - messages.findLastIndex(m => m.role === 'user');
      if (m.role === 'toolResult') {
        const ms = performance.now() - asked, second = calls > 2;
        if (!second) (fresh ? switched : extended).push(ms);
        verify(t, JSON.parse(contentText(m.content)), second || !fresh);
        if (second) return `Checked the ${side} branch.`;
      }
      asked = performance.now();
      return t.call('history', {});
    },
    async run(t) {
      home = t.home;
      async function ask() {
        const text = `${side}-${prompts[side].length}`;
        prompts[side].push(text);
        await t.prompt(text);
        t.check(!existsSync(last!.path), 'the export outlived its run');
      }
      for (let i = 0; i < VISITS; i++) {
        side = i % 2 ? 'left' : 'right';
        await t.prompt(`/go ${side}`);
        fresh = true;
        await ask();
        fresh = false;
        await ask();
      }
      t.check(exports === VISITS * 4, `${exports} exports for ${VISITS} visits`);
      const median = (times: number[]) => times.toSorted((a, b) => a - b)[times.length >> 1];
      const first = median(switched), next = median(extended);
      t.value('extension drift ms', median(extended.slice(-4)) - median(extended.slice(0, 4)));
      t.value('export after a switch ms', first);
      t.value('export after another prompt ms', next);
      t.value('export after another prompt, % of a switch', 100 * next / first);
    },
    exit(t) {
      const cache = `${home}/.cache/bitter-pi`;
      t.check(!existsSync(cache) || !readdirSync(cache).length, 'exports remain after exit');
    },
  };
}
