import { readFileSync } from 'node:fs';
import { deepStrictEqual } from 'node:assert/strict';
import type { Scenario } from 'pi-extcheck';
import { notifications, observe } from './lib/notifications.ts';
import { native, say, serve } from './lib/responses.ts';

const checkpoint = { type: 'compaction', id: 'cmp_1', encrypted_content: 'opaque-A820' };

export default {
  session: 0,
  files: () => observe('bitter-pi:checkpoints:changed'),
  pi: {
    env: { OPENAI_API_KEY: 'offline-fixture' },
    settings: { compaction: { enabled: false, keepRecentTokens: 40 } },
  },
  model({ turn, kind, messages }, t) {
    t.check(kind === 'main', 'unexpected text compaction');
    if (turn === 1) return 'archived-answer';
    if (turn === 2) return 'retained-answer '.repeat(24);
    const text = JSON.stringify(messages);
    t.check((turn === 3 || turn === 4) && JSON.stringify(messages.at(-1)).includes(turn === 3 ? 'switch-away' : 'reuse-handoff'), 'missing new prompt');
    t.check(text.includes('portable-A820') && text.includes('retained-answer') && text.includes('native-reply'), 'missing handoff or tail');
    t.check(!/opaque-A820|Earlier history is in a native checkpoint|archived-answer/.test(text), 'checkpoint leaked across routes');
    return 'Portable reply.';
  },
  async run(t) {
    await t.prompt('old-evidence');
    await t.prompt('recent-question');
    let requests = 0;
    const stop = serve(({ body, input, model }) => {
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
        return say('native-reply');
      }
      t.check(index === 2 && input.length === 4 && text.includes('handoff') &&
        !/retained-answer|continue-here|native-reply|switch-away/.test(body), 'handoff exposed new context');
      return say('portable-A820');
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
      await t.prompt('/model faux/bench');
      deepStrictEqual(notifications(t.project), [saved], 'native replay must not save a summary');
      await t.prompt('switch-away');
      await t.sees(/Portable reply/);
      const changes = [saved, { ...saved, state: 'summarized' }];
      deepStrictEqual(notifications(t.project), changes, 'checkpoint summarized');
      await t.prompt('reuse-handoff');
      deepStrictEqual(notifications(t.project), changes, 'handoff reuse must not report another summary');
      t.check(requests === 3, `expected one cut, replay and handoff, got ${requests} requests`);
    } finally {
      stop();
    }
  },
} satisfies Scenario;
