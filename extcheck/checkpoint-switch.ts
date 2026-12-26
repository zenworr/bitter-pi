import { readFileSync } from 'node:fs';
import type { Scenario } from 'pi-extcheck';
import { call, native, refuse, say, serve, textOf } from './lib/responses.ts';
import { latest } from './lib/turn.ts';

const requests: string[] = [];
let cuts = 0, rejected = false;
export default {
  session: 0,
  pi: {
    extensions: ['lib/checkpoint-switch.ts'],
    env: { OPENAI_API_KEY: 'offline-fixture' },
    settings: { cacheWarming: 'off', retry: { enabled: false }, compaction: { enabled: false, keepRecentTokens: 40 } },
  },
  model({ kind, messages }, t) {
    requests.push('chat');
    const body = JSON.stringify(messages);
    t.check(kind === 'main' && body.includes(`portable-${cuts}`) && !/opaque-|Earlier history is in a native checkpoint/.test(body),
      'expected only readable history on the selected model');
    if (cuts === 1) t.check(textOf(latest(messages)) === 'Context compacted.', 'expected a successful continuation');
    else t.check(body.includes('work since cut answer.'), 'navigation lost the last good reply');
    return 'Resumed.';
  },
  async run(t) {
    const entries = () => readFileSync(t.session, 'utf8').trimEnd().split('\n').map(line => JSON.parse(line));
    const stop = serve(async ({ input, cut, checkpoints }) => {
      if (cut) {
        requests.push('cut');
        if (++cuts === 1) t.check(await Reflect.get(globalThis, Symbol.for('extcheck:switch-model'))(), 'switch during native cut');
        return native(`cmp-${cuts}`, `opaque-${cuts}`);
      }
      const last = textOf(latest(input));
      if (last.startsWith('Write a concise handoff')) {
        t.check(checkpoints.length === 1 && checkpoints[0].encrypted_content === `opaque-${cuts}`, 'wrong checkpoint for handoff');
        if (cuts === 2 && !rejected) {
          rejected = true;
          requests.push('rejected');
          return refuse(400, 'invalid_encrypted_content', 'The encrypted content could not be verified.');
        }
        requests.push('handoff');
        return say(`portable-${cuts}`);
      }
      requests.push(last);
      return last === 'compact now' ? call('compact', {}) : say(`${last} answer. `.repeat(25));
    });
    try {
      await t.prompt('/model openai/gpt-5.4');
      await t.prompt('original task');
      await t.prompt('compact now');
      t.check(requests.join() === 'original task,compact now,cut,handoff,chat' && entries().filter(e => e.type === 'compaction').length === 1,
        `expected one cut, handoff and continuation across the switch: ${requests}`);

      // A new checkpoint without saved text can't be replayed after rejection on this branch.
      requests.length = 0;
      await t.prompt('/model openai/gpt-5.4');
      await t.prompt('more work');
      await t.prompt('/compact');
      await t.prompt('work since cut');
      const reply = entries().findLast(e => e.message?.role === 'assistant');
      await t.prompt('/model faux/bench');
      await t.prompt('resume', { ends: 'aborted' });
      await t.sees(/rejected the encrypted checkpoint/);
      const screen = (await t.screen()).text.replace(/\s+/g, ' ');
      t.check(/\/tree.*last good reply/.test(screen), 'expected /tree advice pointing to the last good reply');
      await t.prompt('retry', { ends: 'aborted' });
      t.check(requests.join() === 'more work,cut,work since cut,rejected', `retried a rejected checkpoint: ${requests}`);
      await t.prompt(`/go-back ${reply.id}`);
      await t.prompt('/model faux/bench');
      await t.prompt('try from earlier reply');
      t.check(requests.slice(4).join() === 'handoff,chat', `expected recovery from the last good reply: ${requests}`);
    } finally { stop(); }
  },
} satisfies Scenario;
