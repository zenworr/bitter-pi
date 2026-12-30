import { sessionTotals } from './history-passes.ts';
import { latest } from './turn.ts';
import { createHash } from 'node:crypto';
import { readFileSync, statSync, writeFileSync } from 'node:fs';
import type { Limit, Scenario, Tools } from 'pi-extcheck';
import { heapMiB } from './heap.ts';
import { call, native, say, serve, textOf, type Answer, type Sent } from './responses.ts';

// One long session that keeps compacting natively, then reopens. Each cycle reads real files,
// asks for a cut, resumes from the checkpoint and reads one more file to finish its answer.
const READS = 4, WARMUP = 3;
const PER_CYCLE = READS + 4; // One request per read, the compact call, the cut, and two to finish.
const opaque = (cycle: number) => createHash('shake256', { outputLength: 60_000 + cycle % 5 * 9_000 }).update(`live-${cycle}`).digest('base64');
const evidence = (cycle: number, i: number) => `live-${cycle} evidence ${i}: checked the revision.\n`.repeat(200 + (cycle * 17 + i * 31) % 40);
const prompt = (cycle: number) => `live-${cycle} request: ` + Array(20).fill('compare each sample with the last revision.').join(' ');

const KEEP = 400;
function recent(cycle: number) {
  const prompts = [];
  let budget = 2 * KEEP;
  for (let i = cycle; i >= -1; i--) {
    const text = i < 0 ? 'left request: compare the samples.' : prompt(i);
    if ((budget -= Math.ceil(text.length / 4)) < 0) break;
    prompts.unshift(text);
  }
  return prompts;
}

let cycle = -1, step = 0, requests = 0, cuts = 0, previous: string[] = [], bytes: number[] = [];
let checkpoint = { id: 'cmp-left', encrypted_content: '' };

function answer(t: Tools, { input, body, cut, checkpoints }: Sent): Answer {
  requests++;
  t.check(checkpoints.length === 1 && checkpoints[0].id === checkpoint.id &&
    (!checkpoint.encrypted_content || checkpoints[0].encrypted_content === checkpoint.encrypted_content), `cycle ${cycle}, step ${step}: wrong checkpoint`);
  t.check(!body.includes('Earlier history is in a native checkpoint'), 'placeholder sent to the provider');
  const items = input.map(i => JSON.stringify(i)), at = step++;
  const extendsPrevious = previous.every((item, i) => item === items[i]);
  if (cut) {
    // The compact call itself stays in the retained tail.
    t.check(at === READS + 1 && extendsPrevious && items.length === previous.length + 1, 'the cut must send the last request and a trigger');
    checkpoint = { id: `cmp-live-${cycle}`, encrypted_content: opaque(cycle) };
    cuts++;
    previous = [];
    return native(checkpoint.id, checkpoint.encrypted_content);
  }
  // Within a segment, requests only grow. That keeps the provider's prompt cache usable.
  t.check(extendsPrevious && items.length > previous.length, `cycle ${cycle}, step ${at}: rewrote the cached prefix`);
  previous = items;
  const last = textOf(latest(input));
  if (at <= READS) {
    t.check(last === (at ? evidence(cycle, at - 1) : prompt(cycle)), `cycle ${cycle}: missing input for step ${at}: ${JSON.stringify(input.slice(-3)).slice(0, 700)}`);
    if (at === READS) bytes.push(body.length);
    return at < READS ? call('read', { path: `evidence-${at}.txt` }) : call('compact', {});
  }
  const where = input.findIndex(i => i.type === 'compaction');
  if (at === READS + 2) {
    t.check(last === 'Context compacted.' && !body.includes('evidence '), 'compacted evidence came back');
    // Recent prompts stay readable across cuts, as many as fit in twice the retained tail.
    const kept = input.slice(0, where).filter(i => i.role === 'user').map(textOf);
    t.check(kept.join('\n') === recent(cycle).join('\n'), `cycle ${cycle}: kept the wrong prompts: ${kept.map(text => text.slice(0, 16))}`);
    return call('read', { path: 'verify.txt' });
  }
  t.check(at === READS + 3 && last === `verified-${cycle}`, `cycle ${cycle}: unexpected request ${at}`);
  return say(`Cycle ${cycle} verified.`);
}

async function work(t: Tools) {
  cycle++;
  step = 0;
  for (let i = 0; i < READS; i++) writeFileSync(`${t.project}/evidence-${i}.txt`, evidence(cycle, i));
  writeFileSync(`${t.project}/verify.txt`, `verified-${cycle}`);
  await t.prompt(prompt(cycle));
  t.check(step === PER_CYCLE && cuts === cycle + 1, `cycle ${cycle}: ${step} requests and ${cuts} cuts`);
}

interface Options { sizes: [number, number] | [number]; measured: number; typed: number; limits: Record<string, Limit>; slow?: boolean; timeout: number; heapMiB?: number }

export function compactions({ measured: MEASURED, typed: TYPED, heapMiB: limitMiB, ...options }: Options): Scenario {
  const LIVE = WARMUP + MEASURED + TYPED;
  return {
    ...options,
    grows: 'the number of native checkpoints saved earlier in the session',
    session: 'lib/checkpoint-session.mjs',
    pi: {
      heapMiB: limitMiB,
      env: { OPENAI_API_KEY: 'offline-fixture' },
      settings: { cacheWarming: 'off', compaction: { enabled: false, keepRecentTokens: KEEP } },
    },
    accept: sessionTotals('the model asked for the session totals once, after reopening'),
    model: () => { throw Error('native compaction must not use another model'); },
    run: [
      async t => {
        const stop = serve(sent => answer(t, sent));
        try {
          await t.prompt('/model openai/gpt-5.4');
          let settled = 0, saved = 0, cpu = process.cpuUsage();
          const times: number[] = [];
          await t.measure('compact and resume', MEASURED, async i => {
            if (i === WARMUP) { settled = heapMiB(); saved = statSync(t.session).size; cpu = process.cpuUsage(); }
            const start = performance.now();
            await work(t);
            if (i >= WARMUP) times.push(performance.now() - start);
          }, { warmup: WARMUP });
          const used = process.cpuUsage(cpu), added = (statSync(t.session).size - saved) / 2 ** 20;
          t.value('CPU per cycle ms', (used.user + used.system) / 1000 / MEASURED);
          t.value('heap kept beyond saved data MiB', Math.max(0, heapMiB() - settled - added));
          const median = (ms: number[]) => ms.sort((a, b) => a - b)[ms.length >> 1];
          const group = Math.floor(MEASURED / 3);
          t.value('later cuts slower by ms', Math.max(0, median(times.slice(-group)) - median(times.slice(0, group))));
          await t.typing('typing while it compacts', async () => { for (let i = 0; i < TYPED; i++) await work(t); });
          await t.typing('typing after compactions', () => t.sleep(1500));
          t.check(requests === LIVE * PER_CYCLE, `${requests} requests for ${LIVE} cycles`);
          t.check(Math.max(...bytes.slice(-5)) < 1.15 * Math.max(...bytes.slice(3, 8)), `requests grew: ${bytes.slice(3, 8)} to ${bytes.slice(-5)}`);
        } finally { stop(); }
      },
      async t => {
        cycle = LIVE - 1;
        let rows: any[] = [], asked = 0;
        const stop = serve(({ input, checkpoints }) => {
          t.check(checkpoints.length === 1 && checkpoints[0].id === `cmp-live-${cycle}` && checkpoints[0].encrypted_content === opaque(cycle), 'reopened with another checkpoint');
          const last = textOf(latest(input));
          if (++asked === 1) {
            t.check(last === 'Continue' && input.some(i => textOf(i) === `Cycle ${cycle} verified.`), 'lost the last answer after reopening');
            return say('Reopened.');
          }
          if (asked === 2) return call('session', {});
          if (asked === 3) {
            const { compactions } = JSON.parse(last);
            t.check(compactions.count === t.size + 1 + LIVE, `counted ${compactions.count} compactions`);
            return call('history', {});
          }
          rows = readFileSync(JSON.parse(last).path, 'utf8').trimEnd().split('\n').map(line => JSON.parse(line));
          return say('Checked.');
        });
        try {
          await t.prompt('/model openai/gpt-5.4');
          await t.measure('first turn after reopening', 1, () => t.prompt('Continue'), { warmup: 0 });
          await t.prompt('Audit the session');
          t.check(asked === 4 && rows.filter(row => row.role === 'compaction' && row.method === 'native').length === t.size + 1 + LIVE, 'missing cuts in the transcript');
          const reads = rows.filter(row => row.role === 'toolResult' && row.text?.startsWith('live-')).map(row => row.text);
          t.check(reads.length === LIVE * READS && reads.every((text, i) => text === evidence(Math.floor(i / READS), i % READS)), 'compacted evidence is missing from the transcript');
        } finally { stop(); }
      },
    ],
  };
}
