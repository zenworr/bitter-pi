import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent';
import { Type } from 'typebox';
import { ours } from '../shared/loadout.ts';
import { sessionCards } from '../shared/activity.ts';
import { onSessionClose } from '../shared/session-close.ts';
const { compactCard } = sessionCards();

// Only the model can request this boundary. A nested tool cannot terminate the
// enclosing script, and termination is only honored for an entire tool batch.
function standalone(ctx: ExtensionContext, id: string) {
  const manager = ctx.sessionManager;
  for (let e = manager.getLeafEntry(); e; e = e.parentId ? manager.getEntry(e.parentId) : undefined) {
    if (e.type !== 'message') continue;
    if (e.message.role === 'toolResult') continue;
    if (e.message.role !== 'assistant') return false;
    const calls = e.message.content.filter(block => block.type === 'toolCall');
    return calls.length === 1 && calls[0].id === id && calls[0].name === 'compact';
  }
  return false;
}

type Result = { outcome: 'success' | 'error'; content: string };
const success: Result = { outcome: 'success', content: 'Context compacted.' };
const failure = (content: string): Result => ({ outcome: 'error', content });

export function registerCompact(pi: ExtensionAPI) {
  const dispatch = 'bitter-session-continue';
  let pending: { result?: Result } | undefined;
  let ready: Result | undefined;
  // A host may not bind command waitForIdle, and Pi can become idle between
  // consecutive cuts. Keep the dispatch alive through the final settled run.
  let chain: PromiseWithResolvers<void> | undefined;
  // Set from acceptance until a turn starts or the request is dropped. The value
  // is what listeners will hear; it stays cancelled until Pi dispatches the result.
  let outcome: Result['outcome'] | 'cancelled' | undefined;
  let sessionId: string | undefined;
  function end() {
    if (!outcome) return;
    const event = { sessionId, outcome };
    outcome = undefined; // A status query from a listener must already see the end.
    pi.events.emit('bitter-pi:session:continuation', event);
  }
  const off = pi.events.on('bitter-pi:session:status', data => {
    const request = data as { sessionId?: unknown; respond?: unknown } | undefined;
    if (sessionId && request?.sessionId === sessionId && typeof request.respond === 'function')
      request.respond({ sessionId, continuing: !!outcome });
  });
  pi.on('session_start', (_, ctx) => { sessionId = ctx.sessionManager.getSessionId(); });
  function finish() { chain?.resolve(); chain = undefined; }
  function clear() {
    pending = undefined;
    if (ready) { ready = undefined; finish(); end(); }
  }
  pi.registerTool({
    ...compactCard,
    name: 'compact', label: 'Compact session', exposure: 'model-only',
    description: 'Compact the current context at the end of this turn. Must be called alone and directly. Pi resumes once with the outcome, even on failure, unless cancelled or superseded by input or navigation.',
    parameters: ours(Type.Object({}, { additionalProperties: false })),
    async execute(id, _args, signal, _update, ctx) {
      signal?.throwIfAborted();
      if (pending || !standalone(ctx, id)) throw new Error('Call compact alone, not in a batch or script.');
      if (ctx.hasPendingMessages()) throw new Error('Handle pending messages before compacting.');
      if (!pi.getCommands().some(c => c.source === 'extension' && c.name === dispatch))
        throw new Error('Session continuation command unavailable or ambiguous.');
      pending = {};
      outcome = 'cancelled';
      return { content: [{ type: 'text', text: 'Compaction requested at the end of this run.' }], details: {}, terminate: true };
    },
  });

  // A new turn (including steering) supersedes a request that hasn't run yet.
  pi.on('turn_start', () => { clear(); end(); });
  pi.on('session_before_switch', clear);
  pi.on('session_before_fork', clear);
  pi.on('session_before_tree', clear);
  onSessionClose(pi, () => { off(); sessionId = outcome = undefined; clear(); finish(); });
  // Pi may already compact at the threshold before reaching agent_settled.
  pi.on('session_compact', () => { if (pending) pending.result = success; });
  pi.on('session_compact_failed', event => {
    if (event.aborted) clear();
    else if (pending) pending.result = failure(event.errorMessage || 'Compaction failed.');
  });
  // Prompts submitted at compaction_end are deferred until after agent_settled.
  // Queue a guarded command behind them, not an irrevocable model request. Pi
  // dispatches extension commands before input processing, without a user entry.
  pi.registerCommand(dispatch, {
    description: 'Internal: deliver a pending compaction result if not superseded.',
    async handler(_args, ctx) {
      const result = ready;
      if (!result) return;
      ready = undefined;
      if (!ctx.isIdle() || ctx.hasPendingMessages()) { finish(); return end(); }
      const final = chain ??= Promise.withResolvers<void>();
      outcome = result.outcome;
      pi.sendMessage({ customType: 'bitter-pi:compact', content: result.content, display: false }, { triggerTurn: true });
      await final.promise;
    },
  });
  pi.on('agent_settled', async (event, ctx) => {
    const request = pending;
    if (!request) { finish(); return end(); }
    try {
      if (event.aborted || !ctx.isIdle() || ctx.hasPendingMessages()) return;
      // Manual compaction waits for idle. Here Pi is idle but still defers a
      // triggered message until all settlement handlers return (also in print).
      const result = request.result ?? await new Promise<Result>(resolve => {
        ctx.compact({ onComplete: () => resolve(success), onError: error => resolve(failure(`Compaction failed: ${error.message.slice(0, 1000)}`)) });
      });
      if (pending === request && ctx.isIdle() && !ctx.hasPendingMessages()) {
        ready = result;
        pi.sendUserMessage(`/${dispatch}`, { expandPromptTemplates: true });
      }
    } finally {
      if (pending === request) pending = undefined;
      if (!ready) { finish(); end(); }
    }
  });
}
