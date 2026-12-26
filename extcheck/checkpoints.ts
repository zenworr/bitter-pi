import { readFileSync } from 'node:fs';
import { deepStrictEqual } from 'node:assert/strict';
import type { Scenario } from 'pi-extcheck';
import { notifications, observe } from './lib/notifications.ts';
import { call, native, refuse, say, serve, textOf } from './lib/responses.ts';

const checkpoint = { type: 'compaction', id: 'cmp_1', encrypted_content: 'opaque-A820' };

export default {
  session: 0,
  files: () => observe('bitter-pi:checkpoints:changed'),
  pi: {
    env: { OPENAI_API_KEY: 'offline-fixture' },
    settings: { compaction: { enabled: true, reserveTokens: 16_384, keepRecentTokens: 40 } },
  },
  model({ turn, kind, messages }, t) {
    t.check(kind === 'main', 'unexpected text compaction');
    if (turn === 1) return 'archived-answer';
    if (turn === 2) return 'retained-answer '.repeat(24);
    const text = JSON.stringify(messages);
    t.check((turn === 3 || turn === 4) && JSON.stringify(messages.at(-1)).includes(turn === 3 ? 'switch-away' : 'reuse-handoff'), 'missing new prompt');
    t.check(text.includes('portable-A820') && text.includes('retained-answer') && text.includes('native-reply') &&
      text.includes('Resumed after outage.'), 'missing handoff or tail');
    t.check(!/opaque-A820|Earlier history is in a native checkpoint|archived-answer/.test(text), 'checkpoint leaked across routes');
    return 'Portable reply.';
  },
  async run(t) {
    await t.prompt('old-evidence');
    await t.prompt('recent-question');
    let requests = 0;
    const stop = serve(({ body, input, model, cut }) => {
      t.check(model === 'gpt-5.4', 'wrong checkpoint model');
      const text = JSON.stringify(input);
      if (++requests === 1) {
        t.check(input.at(-1)?.type === 'compaction_trigger', 'missing native trigger');
        t.check(/old-evidence.*archived-answer.*recent-question/.test(text) && !body.includes('retained-answer'), 'wrong cut');
        return native(checkpoint.id, checkpoint.encrypted_content);
      }
      const items = input.filter(i => i.type === 'compaction');
      const index = input.indexOf(items[0]);
      t.check(items.length === 1 && items[0].encrypted_content === checkpoint.encrypted_content &&
        items[0].id === checkpoint.id, 'missing, altered or duplicated checkpoint');
      t.check(input[index - 2]?.content?.[0]?.text === 'old-evidence' &&
        input[index - 1]?.content?.[0]?.text === 'recent-question', 'wrong native replay prompts');
      t.check(!/archived-answer|Earlier history is in a native checkpoint/.test(body), 'uncompacted or placeholder context');
      if (requests === 2) {
        const tail = JSON.stringify(input.slice(index + 1));
        t.check(/retained-answer.*continue-here/.test(tail), 'missing or misplaced replay tail');
        // Leave enough context for a second native cut with a retained reply.
        return say('native-reply '.repeat(24));
      }
      const last = textOf(input.at(-1)!);
      if (requests === 3) {
        t.check(last === 'compact-again', 'expected another turn on the native model');
        return call('bash', { command: 'printf "first result %0300d" 1' }, 257_000);
      }
      if (requests === 4 || requests === 8) {
        t.check(cut && text.includes('continue-here'), 'expected another native cut');
        return refuse(503, 'server_error', '503 Service Unavailable');
      }
      const pause = 'Automatic attempts resume next run or when the window fills.';
      if (requests === 6) {
        t.check(input.some(i => i.type === 'function_call_output' && textOf(i).startsWith('first result')) &&
          /Compaction failed.*503 Service Unavailable.*context is unchanged/s.test(last) && last.includes(pause), 'missing automatic failure notice or pause');
        return call('bash', { command: 'printf "second result %0300d" 1' }, 257_000);
      }
      if (requests === 7) {
        t.check(!cut && input.some(i => i.type === 'function_call_output' && textOf(i).startsWith('second result')) &&
          !text.includes(pause), 'repeated automatic attempt or pause');
        return call('compact', {});
      }
      if (requests === 10) {
        const tail = JSON.stringify(input.slice(index + 1));
        t.check(/Compaction failed.*Rate limit exceeded.*context is unchanged/s.test(last) &&
          last.includes(pause) && text.split(pause).length === 2 && text.split('Compaction failed:').length === 2 &&
          /retained-answer.*continue-here.*native-reply.*compact-again/.test(tail),
          'expected a failure notice with the previous checkpoint and recent messages');
        return say('Resumed after outage.');
      }
      t.check(index === 2 && input.length === 4 && last.startsWith('Write a concise handoff') &&
        !/retained-answer|continue-here|native-reply|compact-again|Resumed after outage|switch-away/.test(body), 'handoff exposed new context');
      if (requests === 5) return refuse(503, 'server_error', '503 Service Unavailable');
      return requests === 9 ? refuse(429, 'rate_limit_exceeded', 'Rate limit exceeded. Retry in 1s') : say('portable-A820');
    });
    try {
      await t.prompt('/model openai/gpt-5.4');
      await t.prompt('/compact');
      const [header, ...entries] = readFileSync(t.session, 'utf8').trim().split('\n').map(line => JSON.parse(line));
      const cuts = entries.filter(entry => entry.type === 'compaction');
      t.check(cuts.length === 1 && cuts[0].details.window.item.id === checkpoint.id, 'expected one saved checkpoint');
      const saved = { sessionId: header.id, id: cuts[0].id, state: 'saved' };
      deepStrictEqual(notifications(t.project), [saved], 'checkpoint saved');
      await t.prompt('continue-here');
      // Automatic and requested cuts both fail. Only the explicit cut needs a continuation.
      await t.prompt('compact-again');
      t.check(requests === 10, `expected one continuation after the outage, got ${requests} total requests`);
      await t.prompt('/model faux/bench');
      deepStrictEqual(notifications(t.project), [saved], 'native replay must not save a summary');
      await t.prompt('switch-away');
      await t.sees(/Portable reply/);
      const changes = [saved, { ...saved, state: 'summarized' }];
      deepStrictEqual(notifications(t.project), changes, 'checkpoint summarized');
      await t.prompt('reuse-handoff');
      deepStrictEqual(notifications(t.project), changes, 'handoff reuse must not report another summary');
      t.check(requests === 11, `expected one successful handoff after recovery, got ${requests} requests`);
    } finally {
      stop();
    }
  },
} satisfies Scenario;
