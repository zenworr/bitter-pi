import { latest } from './lib/turn.ts';
import { deepStrictEqual } from 'node:assert/strict';
import { contentText } from '@earendil-works/pi-ai';
import type { Scenario } from 'pi-extcheck';

// A message arrives while the child is composing its answer. The acknowledgement
// must not erase that answer. Then reopen Pi and resume the saved child by ID.
const report = 'Review: the unit is milliseconds.';
let cold = false, id = '', calls = 0, sent = 0;

export default {
  session: 0,
  pi: { extensions: ['builtin:codemode'], settings: { defaultTools: ['+codemode'] }, models: [{ id: 'bench' }, { id: 'second' }] },
  async model({ agent, turn, messages, model }, t) {
    const last = latest(messages), text = contentText(last.content);
    if (agent) {
      t.check(model.id === (cold ? 'second' : 'bench'), 'worker request used the wrong model');
      if (cold) {
        t.check(turn === 1 && text === 'Recheck', 'fresh child session after restart');
        t.check(messages.some(m => m.role === 'assistant' && contentText(m.content) === report), 'lost the prior conversation');
        return 'Still milliseconds.';
      }
      if (turn === 1) {
        await t.until('answer');
        return report;
      }
      const mail = JSON.parse(text);
      t.check(turn === 2 && mail.input === 'Acknowledge this' && mail.timestamp === sent, 'wrong follow-up or send time');
      return 'Acknowledged.';
    }
    calls++;
    if (cold) {
      if (turn === 1) {
        const first = messages.find(m => m.role === 'toolResult' && m.toolName === 'agent_run');
        id = JSON.parse(contentText(first.content)).id;
        t.check(typeof id === 'string', 'saved receipt');
        // Collect before Code Mode yields to delivery. There must be no second wake.
        return t.call('codemode', { code: `
          const { id, invocation, freeSlots, depth } = await tools.agent_run({ resume: ${JSON.stringify(id)}, model: 'faux/second', prompt: 'Recheck', description: 'Second pass' });
          const { results: [row] } = await tools.wait({ completionOf: id });
          const inbox = await tools.wait({ timeout_ms: 0 });
          return [id, invocation, freeSlots, depth, row.state, row.result, row.earlierAnswers, inbox.event];` });
      }
      t.check(turn === 2 && last.toolName === 'codemode', 'unexpected delivery after collection');
      deepStrictEqual(JSON.parse(last.content.at(-1).text), [id, 2, 9, 1, 'completed', 'Still milliseconds.', null, 'timeout']);
      return 'Resumed and collected.';
    }
    if (turn === 1) return t.call('agent_run', { subagent_type: 'general-purpose', prompt: 'Review units', description: 'First pass' });
    if (turn === 2) {
      id = JSON.parse(text).id;
      await t.arrived('answer');
      return t.call('send', { to: id, input: 'Acknowledge this' });
    }
    if (turn === 3) {
      const receipt = JSON.parse(text);
      sent = receipt.timestamp;
      t.check(Number.isSafeInteger(sent) && sent > 0, 'missing send time');
      deepStrictEqual(receipt, { id, timestamp: sent });
      return 'Waiting for the review.';
    }
    const expected = { earlierAnswers: [report], result: 'Acknowledged.', state: 'completed' };
    const data = JSON.parse(text);
    if (turn === 4) {
      t.check(data.from === id && data.invocation === 1, 'wake sender');
      for (const [k, v] of Object.entries(expected)) deepStrictEqual(data.completion[k], v);
      return t.call('wait', { completionOf: id, timeout_ms: 0 });
    }
    t.check(turn === 5 && data.event === 'ready', 'completion must remain available after delivery');
    for (const [k, v] of Object.entries({ id, invocation: 1, ...expected })) deepStrictEqual(data.results[0][k], v);
    return 'Both answers verified.';
  },
  run: [async t => {
    await t.prompt('Start the review');
    t.check(calls === 3, 'parent must reach idle first');
    t.signal('answer');
    await t.settle({ within: 5 });
    t.check(calls === 5, 'exactly one idle wake and one collection');
  }, async t => {
    cold = true;
    await t.prompt('Resume the reviewer');
    t.check(calls === 2, 'no unsolicited wake');
  }],
} satisfies Scenario;
