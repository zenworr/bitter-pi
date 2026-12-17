import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent';
import { Type } from 'typebox';
import { sessionCards } from '../shared/activity.ts';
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

type Request = { instructions?: string; outcome?: string; settlingSession?: string; deferred?: AbortSignal };
const success = 'Context compacted.';
const failure = (message: string) => `Compaction failed: ${message.slice(0, 1000)}`;

export function registerCompact(pi: ExtensionAPI) {
  const dispatch = 'bitter-session-continue';
  let pending: Request | undefined;
  let ready: string | undefined;
  // A host may not bind command waitForIdle, and Pi can become idle between
  // consecutive cuts. Keep the dispatch alive through the final settled run.
  let chain: PromiseWithResolvers<void> | undefined;
  function finish() { chain?.resolve(); chain = undefined; }
  function clear() {
    pending = undefined;
    if (ready) { ready = undefined; finish(); }
  }
  pi.registerTool({
    ...compactCard,
    name: 'compact', label: 'Compact session', exposure: 'model-only',
    description: 'Requests compaction of this session’s context as the final action of this turn. Pi starts one follow-up turn with the result, even if compaction fails. Cancellation, new input or navigation can prevent that follow-up. Only standalone calls are supported, not batches or Code Mode scripts.',
    parameters: Type.Object({ instructions: Type.Optional(Type.String({ description: 'Optional summary instructions. With Bitter Pi Checkpoints, providing instructions selects a text summary instead of a native checkpoint.' })) }),
    async execute(id, { instructions }, signal, _update, ctx) {
      signal?.throwIfAborted();
      if (pending || !standalone(ctx, id)) throw new Error('Call compact alone, not in a batch or script.');
      if (ctx.hasPendingMessages()) throw new Error('Handle pending messages before compacting.');
      if (!pi.getCommands().some(c => c.source === 'extension' && c.name === dispatch))
        throw new Error('Session continuation command unavailable or ambiguous.');
      pending = { instructions: instructions?.trim() || undefined };
      return { content: [{ type: 'text', text: 'Compaction requested at the end of this run.' }], details: {}, terminate: true };
    },
  });

  // A new turn (including steering) supersedes a request that hasn't run yet.
  pi.on('turn_start', clear);
  pi.on('session_before_switch', clear);
  pi.on('session_before_fork', clear);
  pi.on('session_before_tree', clear);
  pi.on('session_shutdown', () => { clear(); finish(); });
  // Threshold compaction ignores customInstructions in Pi 1.10. Defer only
  // our own instructed cut to the normal manual path at settlement. If
  // Checkpoints runs first, it can also skip preparing an unused native cut.
  // Steering can trigger a real threshold cut *before* the next turn_start.
  pi.on('agent_end', (_, ctx) => {
    if (pending?.instructions) pending.settlingSession = ctx.sessionManager.getSessionId();
  });
  pi.events?.on('bitter-pi:pending-text-cut', query => {
    if (pending?.settlingSession && query instanceof Set) query.add(pending.settlingSession);
  });
  pi.on('session_before_compact', ({ reason, signal }) => {
    if (reason === 'threshold' && pending?.settlingSession && !signal.aborted) {
      pending.deferred = signal;
      return { cancel: true };
    }
  });
  // Pi may already compact at the threshold before reaching agent_settled.
  pi.on('session_compact', () => { if (pending) pending.outcome = success; });
  pi.on('session_compact_failed', event => {
    if (event.aborted && event.reason === 'threshold' && pending?.deferred && !pending.deferred.aborted) {
      pending.deferred = undefined;
      return;
    }
    if (event.aborted) clear();
    else if (pending) pending.outcome = event.errorMessage || 'Compaction failed.';
  });
  // Prompts submitted at compaction_end are deferred until after agent_settled.
  // Queue a guarded command behind them, not an irrevocable model request. Pi
  // dispatches extension commands before input processing, without a user entry.
  pi.registerCommand(dispatch, {
    description: 'Internal: deliver a pending compaction result if not superseded.',
    async handler(_args, ctx) {
      const content = ready;
      if (!content) return;
      ready = undefined;
      if (!ctx.isIdle() || ctx.hasPendingMessages()) return finish();
      const final = chain ??= Promise.withResolvers<void>();
      pi.sendMessage({ customType: 'bitter-pi:compact', content, display: false }, { triggerTurn: true });
      await final.promise;
    },
  });
  pi.on('agent_settled', async (event, ctx) => {
    const request = pending;
    if (!request) return finish();
    try {
      if (event.aborted || !ctx.isIdle() || ctx.hasPendingMessages()) return;
      // Manual compaction waits for idle. Here Pi is idle but still defers a
      // triggered message until all settlement handlers return (also in print).
      const content = request.outcome ?? await new Promise<string>(resolve => {
        ctx.compact({ customInstructions: request.instructions,
          onComplete: () => resolve(success), onError: error => resolve(failure(error.message)) });
      });
      if (pending === request && ctx.isIdle() && !ctx.hasPendingMessages()) {
        ready = content;
        pi.sendUserMessage(`/${dispatch}`, { expandPromptTemplates: true });
      }
    } finally {
      if (pending === request) pending = undefined;
      if (!ready) finish();
    }
  });
}
