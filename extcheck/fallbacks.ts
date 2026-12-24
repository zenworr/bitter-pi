import { statSync } from 'node:fs';
import type { Scenario, Tools } from 'pi-extcheck';
import { heapMiB } from './lib/heap.ts';
import { native, refuse, say, serve, textOf, type Answer, type Sent } from './lib/responses.ts';

// One session moves between a native provider and one that needs text, with every handover
// that can fail on the way. Each cycle must cost the same, however many came before.
const WARMUP = 3, MEASURED = 16;
const tail = (what: string) => `${what} answer. `.repeat(24).trim();
let cycle = -1, requests: string[] = [], sizes: number[] = [];
let checkpoint = '', summary = '';

/** Exactly this readable history, and nothing from another checkpoint or an earlier one. */
function readable(t: Tools, body: string, what: string, expected: string) {
  const found = [...new Set(body.match(/(portable|text-summary|fallback)-\d+-end/g) ?? [])];
  t.check(found.join() === expected && !body.includes('opaque-') && !body.includes('Earlier history is in a native checkpoint'),
    `cycle ${cycle}, ${what}: saw ${found.join() || 'no summary'}, expected ${expected || 'none'}`);
}

function openai(t: Tools, { input, body, cut, checkpoints }: Sent): Answer {
  const last = textOf(input.at(-1)!), prompt = /^(\w+)-\d+ prompt/.exec(last)?.[1];
  const replays = (what: string) => {
    t.check(checkpoints.length === 1 && checkpoints[0].encrypted_content === checkpoint, `cycle ${cycle}, ${what}: wrong checkpoint`);
    t.check(!/(portable|text-summary|fallback)-\d+-end/.test(body), `cycle ${cycle}, ${what}: sent text beside the checkpoint`);
  };
  if (cut) {
    const failing = requests.includes('return');
    readable(t, body, 'cut', failing ? `text-summary-${cycle}-end` : summary);
    t.check(!checkpoints.length, `cycle ${cycle}: the cut starts from text`);
    requests.push(failing ? 'failed cut' : 'cut');
    // A server without native compaction answers the trigger like a normal message.
    if (failing) return say('I cannot compact.');
    checkpoint = `opaque-${cycle}-`.padEnd(80_000, 'x');
    return native(`cmp-${cycle}`, checkpoint);
  }
  if (last.startsWith('Write a concise handoff')) {
    replays('handoff');
    t.check(!/(replay|switch)-\d+/.test(body), `cycle ${cycle}: the handoff exposed later messages`);
    const failed = requests.includes('failed handoff');
    requests.push(failed ? 'handoff' : 'failed handoff');
    return failed ? say(`portable-${cycle}-end`) : refuse(400, 'usage_limit', 'fixture usage limit');
  }
  if (prompt === 'finish') { readable(t, body, 'finish', summary); requests.push('finish'); return say('Recovered.'); }
  if (prompt === 'work') { readable(t, body, 'work', summary); requests.push('work'); return say(tail(`work-${cycle}`)); }
  if (prompt === 'replay') { replays('replay'); sizes.push(body.length); requests.push('replay'); return say(tail(`replay-${cycle}`)); }
  if (prompt === 'reject') {
    if (!requests.includes('rejected')) {
      replays('reject');
      requests.push('rejected');
      return refuse(400, 'invalid_encrypted_content', 'The encrypted content could not be verified.');
    }
    readable(t, body, 'retry', `portable-${cycle}-end`);
    requests.push('text retry');
    return say(tail(`reject-${cycle}`));
  }
  if (prompt === 'return') {
    readable(t, body, 'return', `text-summary-${cycle}-end`);
    t.check(!checkpoints.length, `cycle ${cycle}: an old checkpoint came back`);
    requests.push('return');
    return say(tail(`return-${cycle}`));
  }
  // Pi's own summarizer, after the native cut failed. It asks about the split turn separately.
  if (splitTurn(body)) { requests.push('fallback turn summary'); return say('Turn summary.'); }
  readable(t, body, 'fallback summary', `text-summary-${cycle}-end`);
  requests.push('fallback summary');
  return say(`fallback-${cycle}-end`);
}

const splitTurn = (body: string) => body.includes('The messages above are earlier context from an ongoing conversation');
const FLOW = ['work', 'cut', 'replay', 'failed handoff', 'handoff', 'switch', 'again', 'rejected', 'text retry', 'text summary', 'turn summary',
  'return', 'failed cut', 'fallback summary', 'fallback turn summary'];

async function work(t: Tools) {
  cycle++;
  requests = [];
  const ask = (what: string, options?: { ends: 'aborted' }) => t.prompt(`${what}-${cycle} prompt`, options);
  await ask('work');
  await t.prompt('/compact');
  await ask('replay');
  await t.prompt('/model faux/bench');
  await ask('switch', { ends: 'aborted' }); // The other provider must not see a request without its history.
  await ask('switch');
  await ask('again');
  // Stop here: a missing handoff would also abort the next rejection recovery.
  if (requests.filter(r => r === 'handoff').length !== 1) throw Error(`cycle ${cycle}: did not reuse the saved handoff`);
  await t.prompt('/model openai/gpt-5.4');
  await ask('reject');
  await t.prompt('/model faux/bench');
  await t.prompt('/compact');
  await t.prompt('/model openai/gpt-5.4');
  await ask('return');
  await t.prompt('/compact');
  summary = `fallback-${cycle}-end`;
  t.check(requests.join() === FLOW.join(), `cycle ${cycle} made other requests: ${requests.join()}`);
}

export default {
  session: 0,
  timeout: 240,
  limits: {
    'switch providers and back': { ms: 500, why: 'a complete cycle includes four switches and 15 offline requests, including failed attempts' },
    'CPU per cycle ms': { max: 500, why: 'one half CPU-second for the entire retry and recovery cycle' },
    'later cycles slower by ms': { max: 50, why: 'older handoffs should not add more than one short pause to the same work' },
    'heap kept beyond saved data MiB': { max: 16, why: 'allow one MiB of overhead per cycle after collecting discarded requests' },
  },
  pi: {
    env: { OPENAI_API_KEY: 'offline-fixture' },
    settings: { cacheWarming: 'off', retry: { enabled: false }, compaction: { enabled: false, keepRecentTokens: 40 } },
  },
  model({ kind, messages }, t) {
    const body = JSON.stringify(messages);
    if (splitTurn(body)) { requests.push('turn summary'); return 'Turn summary.'; }
    readable(t, body, 'other provider', `portable-${cycle}-end`);
    if (kind === 'other') { requests.push('text summary'); return `text-summary-${cycle}-end`; }
    const what = /(switch|again)-\d+ prompt/.exec(JSON.stringify(messages.at(-1)))?.[1];
    t.check(what && body.includes(`replay-${cycle} answer`), `cycle ${cycle}: the other provider lost the recent messages`);
    requests.push(what!);
    return tail(`${what}-${cycle}`);
  },
  async run(t) {
    const stop = serve(sent => openai(t, sent));
    try {
      await t.prompt('/model openai/gpt-5.4');
      let settled = 0, saved = 0, cpu = process.cpuUsage();
      const times: number[] = [];
      await t.measure('switch providers and back', MEASURED, async i => {
        if (i === WARMUP) { settled = heapMiB(); saved = statSync(t.session).size; cpu = process.cpuUsage(); }
        const from = performance.now();
        await work(t);
        if (i >= WARMUP) times.push(performance.now() - from);
      }, { warmup: WARMUP });
      const used = process.cpuUsage(cpu), added = (statSync(t.session).size - saved) / 2 ** 20;
      const median = (list: number[]) => list.sort((a, b) => a - b)[list.length >> 1];
      t.value('CPU per cycle ms', (used.user + used.system) / 1000 / MEASURED);
      t.value('later cycles slower by ms', Math.max(0, median(times.slice(-5)) - median(times.slice(0, 5))));
      t.value('heap kept beyond saved data MiB', Math.max(0, heapMiB() - settled - added));
      await t.prompt(`finish-${cycle} prompt`);
      await t.sees(/Recovered\./);
      t.check(requests.join() === [...FLOW, 'finish'].join() && sizes.length === MEASURED + WARMUP, 'wrong final recovery flow');
      t.check(Math.max(...sizes.slice(-3)) < 1.05 * Math.max(...sizes.slice(1, 4)), `requests grew: ${sizes.join()}`);
    } finally { stop(); }
  },
} satisfies Scenario;
