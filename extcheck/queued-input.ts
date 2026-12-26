import { readFileSync } from 'node:fs';
import { contentText } from '@earendil-works/pi-ai';
import type { Scenario } from 'pi-extcheck';
import { latest } from './lib/turn.ts';

let chats = 0, summaries = 0;
export default {
  session: 0,
  pi: {
    extensions: ['lib/queued-input.ts'],
    settings: { cacheWarming: 'off', retry: { enabled: false }, compaction: { enabled: false, keepRecentTokens: 256 } },
  },
  model({ kind, messages }, t) {
    if (kind === 'other') {
      t.check(chats === 3 && ++summaries === 1, 'expected one summary after the follow-up');
      return 'Earlier work summarized.';
    }
    if (++chats === 1) return t.call('session', {});
    const last = latest(messages);
    if (chats === 2) {
      t.check(last.toolName === 'session' && !messages.some(m => contentText(m.content) === 'Follow up'), 'follow-up delivered too early');
      return t.call('compact', {});
    }
    t.check(chats === 3 && last.role === 'user' && contentText(last.content) === 'Follow up', 'expected only the queued follow-up');
    t.check(messages.some(m => m.role === 'toolResult' && m.toolName === 'compact' && !m.isError), 'compact rejected with input queued');
    return 'Follow-up answered.';
  },
  async run(t) {
    const entries = () => readFileSync(t.session, 'utf8').trimEnd().split('\n').map(line => JSON.parse(line));
    await t.prompt('/model claude-code/offline');
    await t.prompt('Original instruction');
    const messages = entries().filter(e => e.type === 'message').map(e => e.message);
    const replies = messages.filter(m => m.role === 'assistant');
    const billing = Reflect.get(globalThis, Symbol.for('extcheck:billing'));
    t.check(billing.callCount === 2 && replies.length === 2 &&
      replies[0].errorMessage === 'Claude Code billing: this request was charged to usage credits.' &&
      contentText(replies[1].content) === 'Handled: Corrected instruction' &&
      messages.filter(m => m.role === 'user' && contentText(m.content) === 'Corrected instruction').length === 1,
      'expected the billing diagnostic and one answer to the correction');

    await t.prompt('/model faux/bench');
    // Keep this turn intact so Pi only summarizes the earlier conversation.
    await t.prompt('Inspect the session. ' + 'Recent evidence. '.repeat(100));
    const rows = entries(), cuts = rows.filter(e => e.type === 'compaction');
    t.check(chats === 3 && summaries === 1 && cuts.length === 1 && cuts[0].summary === 'Earlier work summarized.', 'expected one cut at settlement');
    t.check(!rows.some(e => e.customType === 'bitter-pi:compact') &&
      rows.filter(e => e.message?.role === 'user' && contentText(e.message.content) === 'Follow up').length === 1,
      'the follow-up should replace the continuation');

    await t.prompt('/model claude-code/offline');
    await t.prompt('Compact and continue. ' + 'Recent evidence. '.repeat(100));
    const after = entries().slice(rows.length);
    t.check(billing.callCount === 6 && after.filter(e => e.kind === 'native-compaction').length === 1 &&
      after.some(e => e.type === 'compaction' && e.summary === 'Text fallback.') &&
      after.some(e => e.message?.role === 'assistant' && contentText(e.message.content) === 'Resumed: Context compacted.'),
      'expected one text fallback and continuation after the native billing diagnostic');
  },
} satisfies Scenario;
