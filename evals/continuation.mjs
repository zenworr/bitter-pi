import { createHash, randomUUID } from 'node:crypto';
import { contentText, fauxAssistantMessage, fauxText, fauxToolCall } from '@earendil-works/pi-ai';
import { compact, handoff } from '../src/checkpoints/native.ts';
import { grade } from './score.mjs';

const minimal = 'Write a concise handoff so another agent can continue without the original conversation. Do not execute tasks.';
const baseline = 'Write a concise handoff to continue this session. Preserve requests, constraints, decisions, files, progress and remaining work. Quote exact identifiers with their sources, including unverified reports. Do not execute tasks.';
const user = content => ({ role: 'user', content, timestamp: Date.now() });

// Reproduce unrelated comparison logs without checking in 120 KB of repetition.
export function expand(row) {
  const turns = row.turns.flatMap(turn => {
    if (turn.drill === undefined) return [turn];
    const seed = n => createHash('sha256').update(`${row.id}-${turn.drill}-${n}`).digest('hex').slice(0, 10);
    const result = Array.from({ length: 44 }, (_, n) =>
      `test-${seed(n)} copied ${n + 13} records to scratch; run ${seed(n + 100)}: ${n % 3 ? 'compared' : 'skipped'}; historical only`).join('\n');
    return [
      { assistant: 'Checking the offline comparison archive; these are unrelated completed drills.' },
      { tool: 'bash', args: { command: 'catalog compare --offline ' + turn.drill }, result, error: false },
    ];
  });
  return { ...row, turns, comparator: minimal };
}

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
  const pi = { getSettings: () => ({}) };
  let arm;
  const ctx = {
    thinkingLevel: 'low', sessionManager: { getSessionId: randomUUID },
    modelRegistry: {
      find: () => source,
      hasConfiguredAuth: () => true,
      streamSimple(model, context, options) {
        // Both handoffs use the real request hooks and the same checkpoint.
        // Responses rejects a compaction trigger below its 20k output limit.
        if (!arm) options = { ...options, maxTokens: 20000 };
        if (arm === 'baseline') context = { messages: [user(row.comparator ?? baseline)] };
        return { result: () => request(model, context, options) };
      },
    },
  };
  const deadline = () => AbortSignal.timeout(60000);
  const operation = () => ({ signal: deadline(), appendUsage() {} });
  const cp = await compact(pi, ctx, source, messages(row), null, 16000, operation());
  if (!cp?.details?.window?.item) throw Error('No native Responses checkpoint');
  const results = {};
  const order = Number(row.id.at(-1)) % 2 ? ['baseline', 'current'] : ['current', 'baseline'];
  for (arm of order) {
    const summary = await handoff(pi, ctx, cp.details, operation());
    if (!summary) throw Error('Native handoff unavailable');
    const prompt = 'This is the handoff from the previous part of the session:\n<handoff>\n' + summary +
      '\n</handoff>\n\n' + row.question;
    const answer = await request(reader, { messages: [user(prompt)] }, { signal: deadline() });
    const text = answer.stopReason === 'stop' && !answer.content.some(b => b.type === 'toolCall')
      ? contentText(answer.content, '') : '';
    results[arm] = { ...grade(row.expected, text), bytes: Buffer.byteLength(summary) };
  }
  return results;
}
