import { createHash } from 'node:crypto';
import type { Scenario, Tools } from 'pi-extcheck';
import { native, say, serve, textOf, type Answer, type Sent } from './lib/responses.ts';

// Two branches of one session, each with its own checkpoint. Every request must carry the
// checkpoint of the branch it is on, and a handoff written on one branch stays there.
type Side = 'left' | 'right';
const VISITS = 16, ROUNDS = 4, WARMUP = 3;
// Match the two encrypted items seeded by checkpoint-session.mjs, not just their IDs.
function initial(name: Side, bytes: number) {
  const opaque = createHash('shake256', { outputLength: bytes * 3 / 4 }).update(name).digest('base64');
  return { id: `cmp-${name}`, opaque, prompt: `${name} request: compare the samples.`, turns: [] as string[], handoffs: 0 };
}
const state = { left: initial('left', 80_000), right: initial('right', 142_000) };
let side: Side = 'left', turn = 0, requests = 0, cuts = 0;
const other = () => side === 'left' ? 'right' : 'left';

/** Turns since this branch's cut, and none from the other branch. */
function belongs(t: Tools, body: string, what: string) {
  const { turns } = state[side];
  if (what !== 'handoff') t.check(turns.every(text => body.includes(text)), `${what}: lost messages on the ${side} branch`);
  t.check(!new RegExp(`${other()}-(turn|text)-\\d+|"cmp-${other()}|${other()} (tail|request:)`).test(body), `${what}: the ${side} branch saw the ${other()} one`);
}

function answer(t: Tools, { input, body, cut, checkpoints }: Sent): Answer {
  requests++;
  const branch = state[side], handoff = textOf(input.at(-1)!).startsWith('Write a concise handoff');
  t.check(checkpoints.length === 1 && checkpoints[0].id === branch.id, `the ${side} branch replayed ${checkpoints.map(c => c.id)}, not ${branch.id}`);
  const before = input[input.indexOf(checkpoints[0]) - 1];
  t.check(checkpoints[0]?.encrypted_content === branch.opaque && before?.role === 'user' && textOf(before) === branch.prompt,
    `the ${side} branch replayed the wrong encrypted state or retained prompt`);
  if (handoff) {
    belongs(t, body, 'handoff');
    branch.handoffs++;
    return say(`${side}-text-${cuts}`);
  }
  if (cut) {
    belongs(t, body, 'cut');
    branch.id = `cmp-${side}-${++cuts}`;
    branch.opaque = `${side}-state-${cuts}`.padEnd(80_000, 'x');
    branch.prompt = branch.turns.at(-1)!;
    return native(branch.id, branch.opaque);
  }
  belongs(t, body, 'turn');
  return say(`${side}-turn-${turn} answer. `.repeat(24));
}

async function visit(t: Tools) {
  side = other();
  const before = performance.now();
  await t.prompt(`/go ${side}`);
  const start = performance.now();
  await ask(t);
  return { switchMs: start - before, replyMs: performance.now() - start };
}
async function ask(t: Tools) {
  const text = `${side}-turn-${++turn} question`;
  state[side].turns.push(text);
  await t.prompt(text);
}

export default {
  grows: 'the number of native checkpoints before the branches split',
  sizes: [16, 296],
  session: 'lib/checkpoint-session.mjs',
  timeout: 240,
  limits: {
    'switch branch and answer': { growthMs: 300, ms: 350, why: 'Pi rebuilds a 60,000-entry branch on navigation; time the next reply separately' },
    'navigation ms': { max: 300, why: 'switching leaf rebuilds the active path once, not once per reply' },
    'first reply after switching ms': { max: 100, why: 'stock Pi takes about 60 ms on this large branch; keep the first reply within a tenth of a second' },
  },
  pi: {
    env: { OPENAI_API_KEY: 'offline-fixture' },
    extensions: ['lib/branch-command.ts'],
    settings: { cacheWarming: 'off', compaction: { enabled: false, keepRecentTokens: 40 } },
  },
  model({ kind, messages }, t) {
    const body = JSON.stringify(messages);
    t.check(kind === 'main' && body.includes(`${side}-text-${cuts}`) && !body.includes('Earlier history is in a native checkpoint'), `the ${side} branch has no readable history`);
    belongs(t, body, 'other provider');
    return `${side}-turn-${turn} answer. `.repeat(24);
  },
  async run(t) {
    const stop = serve(sent => answer(t, sent));
    try {
      await t.prompt('/model openai/gpt-5.4');
      const switches: number[] = [], replies: number[] = [];
      await t.measure('switch branch and answer', VISITS, async i => {
        const { switchMs, replyMs } = await visit(t);
        if (i >= WARMUP) { switches.push(switchMs); replies.push(replyMs); }
      }, { warmup: WARMUP });
      const median = (ms: number[]) => ms.sort((a, b) => a - b)[VISITS / 2];
      t.value('navigation ms', median(switches));
      t.value('first reply after switching ms', median(replies));
      t.check(requests === VISITS + WARMUP, `${requests} requests for ${VISITS + WARMUP} visits`);
      for (let i = 0; i < ROUNDS; i++) {
        await visit(t);
        await t.prompt('/compact');
        state[side].turns = [];
        state[side].handoffs = 0;
        // The new handoff belongs to this cut. Coming back must reuse it, not pay for another.
        await t.prompt('/model faux/bench');
        await ask(t);
        await t.prompt('/model openai/gpt-5.4');
        await visit(t);
        await visit(t);
        await t.prompt('/model faux/bench');
        await ask(t);
        await t.prompt('/model openai/gpt-5.4');
        t.check(state[side].handoffs === 1, `${state[side].handoffs} handoffs for one checkpoint`);
      }
      // Per round: three native visits, a cut, and a single handoff for both text turns.
      t.check(cuts === ROUNDS && requests === VISITS + WARMUP + 5 * ROUNDS && turn === VISITS + WARMUP + 5 * ROUNDS,
        `${cuts} cuts, ${requests} native requests, ${turn} turns`);
    } finally { stop(); }
  },
} satisfies Scenario;
