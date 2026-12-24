import type { Scenario } from 'pi-extcheck';

// The faux provider can't emit native events. Keep Pi's Responses serializer, stream
// parser and request hooks; script only the HTTP boundary while OpenAI is in use.
const checkpoint = { type: 'compaction', id: 'cmp_1', encrypted_content: 'opaque-A820' };
function responses(answer: string | typeof checkpoint, id: number) {
  const item = typeof answer === 'string'
    ? { type: 'message', id: `msg_${id}`, role: 'assistant', content: [{ type: 'output_text', text: answer }] }
    : answer;
  const events = [
    { type: 'response.output_item.done', output_index: 0, item },
    { type: 'response.completed', response: { status: 'completed', output: [item] } },
  ];
  return new Response(events.map(e => `data: ${JSON.stringify(e)}\n\n`).join(''), {
    headers: { 'Content-Type': 'text/event-stream' },
  });
}

export default {
  session: 0,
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
    const original = globalThis.fetch;
    let requests = 0;
    globalThis.fetch = async (url, init) => {
      t.check(String(url) === 'https://api.openai.com/v1/responses', `unexpected endpoint: ${url}`);
      const body = String(init?.body);
      const { input, model } = JSON.parse(body);
      t.check(model === 'gpt-5.4', 'wrong checkpoint model');
      const text = JSON.stringify(input);
      if (++requests === 1) {
        t.check(input.at(-1).type === 'compaction_trigger', 'missing native trigger');
        t.check(/old-evidence.*archived-answer.*recent-question/.test(text) && !body.includes('retained-answer'), 'wrong cut');
        return responses(checkpoint, requests);
      }
      const items = input.filter((i: any) => i.type === 'compaction');
      const index = input.indexOf(items[0]);
      t.check(items.length === 1 && items[0].encrypted_content === checkpoint.encrypted_content &&
        items[0].id === checkpoint.id, 'missing, altered or duplicated checkpoint');
      t.check(input[index - 2]?.content?.[0]?.text === 'old-evidence' &&
        input[index - 1]?.content?.[0]?.text === 'recent-question', 'wrong native replay prompts');
      t.check(!/archived-answer|Earlier history is in a native checkpoint/.test(body), 'uncompacted or placeholder context');
      if (requests === 2) {
        const tail = JSON.stringify(input.slice(index + 1));
        t.check(/retained-answer.*continue-here/.test(tail), 'missing or misplaced replay tail');
        return responses('native-reply', requests);
      }
      t.check(index === 2 && input.length === 4 && text.includes('handoff') &&
        !/retained-answer|continue-here|native-reply|switch-away/.test(body), 'handoff exposed new context');
      return responses('portable-A820', requests);
    };
    try {
      await t.prompt('/model openai/gpt-5.4');
      await t.prompt('/compact');
      await t.prompt('continue-here');
      await t.prompt('/model faux/bench');
      await t.prompt('switch-away');
      await t.sees(/Portable reply/);
      await t.prompt('reuse-handoff');
      t.check(requests === 3, `expected one cut, replay and handoff, got ${requests} requests`);
    } finally {
      globalThis.fetch = original;
    }
  },
} satisfies Scenario;
