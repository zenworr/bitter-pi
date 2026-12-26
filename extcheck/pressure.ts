import { latest } from './lib/turn.ts';
import type { Scenario, Tools } from 'pi-extcheck';
import { call, native, refuse, say, serve, textOf, type Answer, type Input, type Sent } from './lib/responses.ts';

// One prompt that reads far more than fits in the context. Pi has to compact on its own, in the
// middle of the tool loop, while someone types. First natively, then with text on another provider.
const FILES = 48, THRESHOLD = 40_000, WINDOW = 272_000, OVERFLOW_AT = 20;
const file = (i: number) => `part ${i}: checked the offsets and the revision.\n`.repeat(480 + i * 37 % 120);
const largest = Math.max(...Array.from({ length: FILES }, (_, i) => file(i).length)) / 4;
// Encrypted state is large on the wire but a provider doesn't charge its length as tokens.
const opaque = (items: Input[]) => items.reduce((n, item) => n + item.encrypted_content.length, 0);
const tokens = (body: string) => Math.ceil(body.length / 4);

let read = 0, requests = 0, cuts = 0, handoffs = 0, summaries = 0, sinceCut = 0, overflowed = false, retried = false;
let checkpoint = 'cmp-left', text = '', overflowStart = 0, recoveryMs = 0;

/** Every file once, in order, and never more than the threshold plus the result that crossed it. */
function next(t: Tools, last: string, size: number, how: string) {
  t.check(size < THRESHOLD + 2 * largest, `${how}: sent ${size} tokens after ${read} files`);
  if (retried) {
    t.check(text === 'overflow-summary-end', 'retry did not use the recovery summary');
    recoveryMs = performance.now() - overflowStart;
    retried = false;
  } else if (read) t.check(last === file(read - 1), `${how}: file ${read - 1} did not reach the model`);
}
function cutDone(t: Tools, how: string) {
  t.check(sinceCut >= 3, `${how}: compacted again after ${sinceCut} files`);
  sinceCut = 0;
  cuts++;
}

function openai(t: Tools, { input, body, cut, checkpoints }: Sent): Answer {
  const last = textOf(latest(input)), size = tokens(body) - Math.ceil(opaque(checkpoints) / 4);
  t.check(!body.includes('Earlier history is in a native checkpoint'), 'placeholder sent to the provider');
  t.check(checkpoints.map(c => c.id).join() === (text ? '' : checkpoint) && (!text || body.includes(text)), `file ${read}: lost the earlier history`);
  if (cut) {
    cutDone(t, 'native');
    checkpoint = `cmp-auto-${cuts}`;
    text = '';
    return native(checkpoint, `state-${cuts}`.padEnd(80_000, 'x'));
  }
  if (last.startsWith('Write a concise handoff')) {
    handoffs++;
    text = 'portable-history-end';
    return say(text);
  }
  if (/^(# C|<c)onversation/.test(last)) {
    summaries++;
    text = 'overflow-summary-end';
    sinceCut = 0;
    return say(text);
  }
  requests++;
  next(t, last, size, 'native');
  // The provider can count more tokens than Pi does. Pi then has one attempt to recover.
  if (read === OVERFLOW_AT && !overflowed) {
    overflowStart = performance.now();
    overflowed = retried = true;
    return refuse(400, 'context_length_exceeded', 'Your input exceeds the context window of this model.');
  }
  if (read === FILES) return say('All parts checked.', size);
  sinceCut++;
  return call('read', { path: `part-${read++}.txt` }, size);
}

async function audit(t: Tools, name: string) {
  read = requests = cuts = sinceCut = summaries = 0;
  await t.typing(name, () => t.prompt('Audit every part'));
  await t.sees(/All parts checked\./);
  t.check(read === FILES && cuts >= 4 && cuts <= FILES / 3, `${name}: ${read} files, ${cuts} cuts`);
}

export default {
  grows: 'the number of native checkpoints saved earlier in the session',
  sizes: [16, 296],
  session: 'lib/checkpoint-session.mjs',
  timeout: 240,
  limits: {
    'typing through native cuts': { ms: 50, growthMs: 33, why: 'allow two frames of added delay during repeated automatic cuts' },
    'typing through text cuts': { ms: 50, growthMs: 33, why: 'allow two frames of added delay during repeated automatic cuts' },
    'overflow recovery ms': { max: 500, why: 'one handoff, text summary and retry, without provider latency' },
    'typing after recovery': { ms: 16, why: 'the prompt must be responsive again after compaction' },
  },
  files: () => Object.fromEntries(Array.from({ length: FILES }, (_, i) => [`project/part-${i}.txt`, file(i)])),
  pi: {
    env: { OPENAI_API_KEY: 'offline-fixture' },
    models: [{ id: 'bench', contextWindow: WINDOW }],
    settings: { cacheWarming: 'off', retry: { enabled: false },
      compaction: { enabled: true, reserveTokens: WINDOW - THRESHOLD, keepRecentTokens: 4000 } },
  },
  model({ kind, messages }, t) {
    const body = JSON.stringify(messages), size = tokens(messages.map(textOf).join('')), last = textOf(latest(messages));
    const usage = { input: size, cacheRead: 0, cacheWrite: 0 }; // Otherwise the scripted cache counts it again.
    if (kind === 'other') {
      const n = ++summaries;
      // A split turn is summarized on its own, without the earlier summary.
      if (body.includes('The messages above are earlier context from an ongoing conversation')) return 'Turn summary.';
      t.check(body.includes(text), 'the summary lost the one before');
      cutDone(t, 'text');
      return text = `summary-${n}-end`;
    }
    requests++;
    t.check(body.includes(text) && !body.includes('Earlier history is in a native checkpoint'), `file ${read}: lost the earlier summary`);
    next(t, last, size, 'text');
    if (read === FILES) return t.reply('All parts checked.', { usage });
    sinceCut++;
    return t.call('read', { path: `part-${read++}.txt` }, { usage });
  },
  async run(t) {
    const stop = serve(sent => openai(t, sent));
    try {
      await t.prompt('/model openai/gpt-5.4');
      await audit(t, 'typing through native cuts');
      t.check(overflowed && handoffs === 1 && summaries >= 1 && summaries <= 2, `overflow recovery used ${handoffs} handoffs and ${summaries} summaries`);
      t.check(requests === FILES + 2, `${requests} requests for ${FILES} files and one retry`);
      t.check(recoveryMs > 0, 'no successful retry after overflow');
      t.value('overflow recovery ms', recoveryMs);
      await t.prompt('/model faux/bench');
      await audit(t, 'typing through text cuts');
      t.check(handoffs === 2 && requests === FILES + 1, `${handoffs} handoffs, ${requests} requests for ${FILES} files`);
      t.check(summaries >= cuts && summaries <= 2 * cuts, `${summaries} summaries for ${cuts} text cuts`);
      await t.typing('typing after recovery', () => t.sleep(1500));
    } finally { stop(); }
  },
} satisfies Scenario;
