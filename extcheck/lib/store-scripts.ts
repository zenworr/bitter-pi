import { latest } from './turn.ts';
import { deepStrictEqual } from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { contentText } from '@earendil-works/pi-ai';
import type { Request, Tools } from 'pi-extcheck';
import { heapMiB } from './heap.ts';

export type Values = Record<string, unknown>;
interface Branch { leaf: string; values: Values }
export interface Row { key: string; chars: number }

const byKey = (a: Row, b: Row) => a.key < b.key ? -1 : 1;

/** What the session script stored on each branch. */
export const saved = (t: Tools): { main: Branch; sibling: Branch } => JSON.parse(readFileSync(`${t.project}/store.json`, 'utf8'));

/** What a listing should say about these values. */
export const lengths = (values: Values): Row[] => Object.entries(values)
  .map(([key, value]) => ({ key, chars: key.length + JSON.stringify(value).length }));

export function same(rows: Row[], values: Values) {
  deepStrictEqual(rows.sort(byKey), lengths(values).sort(byKey));
}

/** A checksum of a listing in any order. Also runs inside scripts. */
export function digest(rows: { key: string; chars: number }[]) {
  let sum = 7;
  for (const line of rows.map(row => row.key + ':' + row.chars).sort()) {
    for (let i = 0; i < line.length; i++) sum = (sum * 31 + line.charCodeAt(i)) % 4294967291;
  }
  return rows.length + '-' + sum;
}

/** The model runs one script per prompt. The user decides which, and gets what it returned. */
export function scripts() {
  let code = '', result: any, failing = false;
  async function run(t: Tools, body: string, fails = false) {
    code = `const answer = await (async () => { ${body} })(); return 'result:' + JSON.stringify(answer);`;
    result = undefined;
    failing = fails;
    await t.prompt('Run the script');
    t.check(result !== undefined, 'the script returned nothing');
    return result;
  }
  return {
    model({ messages }: Request, t: Tools) {
      const last = latest(messages), text = contentText(last.content);
      if (last.role !== 'toolResult') return t.call('codemode', { code }, { mayFail: failing });
      if (failing) result = text;
      else {
        t.check(text.includes('result:'), `the script failed: ${text.slice(0, 200)}`);
        result = JSON.parse(text.split('result:').at(-1)!);
      }
      return t.reply('Done.');
    },
    script: (t: Tools, body: string) => run(t, body),
    failingScript: (t: Tools, body: string): Promise<string> => run(t, body, true),
  };
}

/** Let cleanup scheduled by the first collections run before sampling retained memory. */
export async function heap(t: Tools) {
  heapMiB();
  await t.sleep(150);
  return heapMiB();
}
