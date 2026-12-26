import { latest } from './lib/turn.ts';
import { deepStrictEqual } from 'node:assert/strict';
import { contentText } from '@earendil-works/pi-ai';
import type { Scenario } from 'pi-extcheck';

// Distinct powers of two identify the compact call, summary, inspection, final reply and cold inspection.
const usage = (n: number) => ({ input: n, output: 2 * n, cacheRead: 3 * n, cacheWrite: 4 * n });
const counts = (n: number, saved = 0) => ({ ...usage(n), input: saved + n, costUsd: saved / 8000 });
const summary = 'Synthetic summary K29';
let cold = false, summaries = 0, requests = 0, previous: string[];

export default {
  session: 'lib/session-branch.mjs',
  pi: { settings: { compaction: { enabled: true, reserveTokens: 1000, keepRecentTokens: 256 } } },
  model({ kind, messages, systemPrompt }, t) {
    const last = latest(messages), text = contentText(last.content);
    if (kind === 'other') {
      summaries++;
      t.check(!cold && text.includes('Archived task Z71') && !text.includes('Discarded'), 'summarize the active branch');
      return t.reply(summary, { usage: usage(2) });
    }
    t.check(kind === 'main', 'only the main session should run');
    const readings = messages.map(m => contentText(m.content)).filter(text => text.startsWith('[Pi] ctx '));
    requests++;
    if (!cold && requests === 1) return t.call('compact', {}, { usage: usage(1) });
    if (requests === (cold ? 1 : 2)) {
      t.check(text === (cold ? 'Inspect again' : 'Context compacted.'), `unexpected continuation: ${text.slice(0, 100)}`);
      const context = messages.map(m => contentText(m.content));
      t.check(context.some(s => s.includes(summary)), 'summary in model context');
      t.check(context.filter(s => s === 'Context compacted.').length === 1, 'exactly one continuation');
      return t.call('session', {}, { usage: usage(cold ? 16 : 4) });
    }
    if (cold && requests === 3) {
      t.check(text === 'Time a batch', 'unexpected extra response');
      previous = readings;
      return [t.call('bash', { command: 'sleep .05; printf abcd' }), t.call('bash', { command: 'printf 12345678' })];
    }
    if (cold && requests === 4) {
      deepStrictEqual(readings.slice(0, -1), previous, 'a previous reading changed or a second one appeared during the batch');
      const timed = /tools \+3\/([\d.]+)(ms|s) •/.exec(readings.at(-1)!);
      t.check(timed && Number(timed[1]) * (timed[2] === 's' ? 1000 : 1) >= 40, 'missing aggregate batch duration or tokens');
      return 'Measured.';
    }
    t.check(last.toolName === 'session', 'expected session result');
    t.check(readings.length === (cold ? 3 : 1) && /tools \+\d+\/.* • \d\d:\d\d:\d\d UTC$/.test(readings.at(-1)!),
      'one reading per completed turn, never a pre-compaction reading');
    const added = Math.ceil(text.length / 4), total = (cold ? 160 : 40) + added;
    t.check(readings.at(-1)!.startsWith(`[Pi] ctx ${total}/`) && readings.at(-1)!.includes(`tools +${added}/`),
      `context must include exactly the returned results: ${readings.at(-1)}`);
    const info = JSON.parse(text);
    const { compactions, context } = info;
    t.check(compactions.count === 1 && compactions.last.tokensBefore > 0 && compactions.last.tokensBefore !== 9000, 'only the active cut counts');
    t.check(context.autoCompaction && context.reserve === 1000 && context.threshold === context.window - 1000 && context.keepRecentTokens === 256, 'compaction settings');
    t.check(systemPrompt.includes(`automatically compacts above ${context.threshold.toLocaleString('en-US')} tokens`) &&
      systemPrompt.includes('keeping approximately 256 tokens of recent messages verbatim'), 'prompt and session disagree');
    t.check(context.used > 0 && context.remaining === context.window - context.used, 'remaining context must exclude used tokens');
    deepStrictEqual(info.usage, {
      lastInference: counts(cold ? 16 : 4),
      sinceInput: { direct: counts(cold ? 16 : 7) },
      session: { direct: counts(cold ? 31 : 7, 3000), subagents: counts(0, 1000) },
    });
    return t.reply('Inspected.', { usage: usage(8) });
  },
  run: [
    async t => {
      // Make the user message the cut point so Pi needn't summarize a split turn.
      await t.prompt('Compact now. ' + 'Recent evidence. '.repeat(100));
      t.check(summaries === 1 && requests === 3, `expected one summary and one resumed inspection: ${summaries}/${requests}`);
    },
    async t => {
      cold = true;
      await t.prompt('Inspect again');
      t.check(!summaries && requests === 2, 'restart must not replay compaction or continuation');
      await t.prompt('Time a batch');
      t.check(requests === 4, 'one continuation for two tools');
    },
  ],
} satisfies Scenario;
