import { randomUUID } from 'node:crypto';
import { contentText, fauxAssistantMessage, fauxText, fauxToolCall } from '@earendil-works/pi-ai';
import { compact, handoff } from '../src/checkpoints/native.ts';
import { grade } from './score.mjs';

const baseline = 'Write a concise handoff to continue this session. Preserve requests, constraints, decisions, files, progress and remaining work. Quote exact identifiers with their sources, including unverified reports. Do not execute tasks.';
export const user = content => ({ role: 'user', content, timestamp: Date.now() });

// Expand synthetic history as messages, never as executable tools.
function messages({ id, turns }) {
  return turns.flatMap((turn, i) => {
    if (turn.user) return user(turn.user);
    if (turn.assistant) return fauxAssistantMessage(turn.assistant);
    const call = fauxToolCall(turn.tool, turn.args, { id: 'call_' + id + '_' + i });
    return [fauxAssistantMessage(call, { stopReason: 'toolUse' }), {
      role: 'toolResult', toolCallId: call.id, toolName: turn.tool, content: [fauxText(turn.result)],
      isError: turn.error ?? false, timestamp: Date.now(),
    }];
  });
}

export async function pair(row, source, reader, request) {
  const pi = { getSettings: () => ({}), appendUsage() {} };
  let arm;
  const ctx = {
    thinkingLevel: 'low', sessionManager: { getSessionId: randomUUID },
    modelRegistry: {
      find: () => source,
      streamSimple(model, context, options) {
        // Both handoffs use the real request hooks and the same checkpoint.
        // Responses rejects a compaction trigger below its 20k output limit.
        if (!arm) options = { ...options, maxTokens: 20000 };
        if (arm === 'baseline') context = { messages: [user(baseline)] };
        return { result: () => request(model, context, options) };
      },
    },
  };
  const deadline = () => AbortSignal.timeout(60000);
  const cp = await compact(pi, ctx, source, messages(row), null, 16000, deadline());
  if (!cp?.details?.window?.item) throw Error('No native Responses checkpoint');
  const results = {};
  const order = Number(row.id.at(-1)) % 2 ? ['baseline', 'current'] : ['current', 'baseline'];
  for (arm of order) {
    const summary = await handoff(pi, ctx, cp.details, deadline());
    const prompt = 'This is the handoff from the previous part of the session:\n<handoff>\n' + summary +
      '\n</handoff>\n\n' + row.question;
    const answer = await request(reader, { messages: [user(prompt)] }, { signal: deadline() });
    const text = answer.stopReason === 'stop' && !answer.content.some(b => b.type === 'toolCall')
      ? contentText(answer.content, '') : '';
    results[arm] = { ...grade(row.expected, text), bytes: Buffer.byteLength(summary) };
  }
  return results;
}
