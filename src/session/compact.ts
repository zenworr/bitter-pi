import { randomUUID } from 'node:crypto';
import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext } from '@earendil-works/pi-coding-agent';
import { Type } from 'typebox';
import { ours } from '../shared/loadout.ts';
import { compactCard } from './cards.ts';
import { onSessionClose } from '../shared/session-close.ts';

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

// valid: whether the context this result describes is still the one Pi would resume.
type Result = { outcome: 'success' | 'error'; content: string; valid?: () => boolean };
const success: Result = { outcome: 'success', content: 'Context compacted.' };
const failure = (content: string, valid?: Result['valid']): Result => ({ outcome: 'error', content, valid });
const cancelled = 'Compaction cancelled.';
const usable = (result?: Result | null): result is Result => !!result && (!result.valid || result.valid());

export function registerCompact(pi: ExtensionAPI) {
  const dispatch = 'bitter-session-continue';
  const available = () => pi.getCommands().some(c => c.source === 'extension' && c.name === dispatch);
  let pending: { id: string; result?: Result | null; sent?: boolean; retained?: Result; input?: 'queued' | 'delivered' } | undefined;
  // The queued command may still arrive after a newer prompt ended the request.
  let queued = false;
  let sessionId: string | undefined;
  function end(outcome: Result['outcome'] | 'cancelled' = 'cancelled') {
    if (!pending) return;
    const { id } = pending;
    pending = undefined; // A status query from a listener must already see the end.
    pi.events.emit('bitter-pi:workflow:end', { sessionId, id });
    pi.events.emit('bitter-pi:session:continuation', { sessionId, outcome });
  }
  const off = pi.events.on('bitter-pi:session:status', data => {
    const request = data as { sessionId?: unknown; respond?: unknown } | undefined;
    if (sessionId && request?.sessionId === sessionId && typeof request.respond === 'function')
      request.respond({ sessionId, continuing: !!pending });
  });
  // Checkpoints vetoed this cut but can still replay the previous one.
  const offRetained = pi.events.on('bitter-pi:checkpoints:retained', data => {
    const event = data as { sessionId?: unknown; valid?: unknown; notice?: unknown } | undefined;
    if (pending && sessionId && event?.sessionId === sessionId && typeof event.valid === 'function' && typeof event.notice === 'string') {
      pending.retained = failure(event.notice, event.valid as () => boolean);
    }
  });
  pi.on('session_start', (_, ctx) => { sessionId = ctx.sessionManager.getSessionId(); });
  // Keep the command open through the *last* run, even if a prompt replaces
  // the continuation. A bound idle wait also covers later settlement listeners
  // and their deferred work. Unbound SDK hosts only have agent_settled.
  let chain: (PromiseWithResolvers<void> & { ctx: ExtensionCommandContext; idle?: Promise<void> }) | undefined;
  pi.on('agent_start', () => { if (chain) chain.idle = chain.ctx.waitForIdle(); });
  function finish() { chain?.resolve(chain.idle); chain = undefined; }
  // Shutdown resets both sides independently, regardless of listener order.
  onSessionClose(pi, () => { off(); offRetained(); sessionId = pending = undefined; chain?.resolve(); chain = undefined; });
  pi.registerTool({
    ...compactCard,
    name: 'compact', label: 'Compact session', exposure: 'model-only',
    description: 'Request context compaction at the end of this run. Call directly as the only tool in your reply. ' +
      'Pi resumes once with the outcome, even on failure. Cancellation, new input or navigation can prevent this. ' +
      'Queued input may arrive before compaction instead.',
    parameters: ours(Type.Object({}, { additionalProperties: false })),
    async execute(id, _args, signal, _update, ctx) {
      signal?.throwIfAborted();
      if (!standalone(ctx, id) || (pending && pending.input !== 'delivered')) throw new Error('Call compact alone, not in a batch or script.');
      if (!available()) throw new Error(`Compaction did not start: /${dispatch} is missing or used by another extension. If two extensions provide this command, use pi config in a terminal to disable one before starting Pi again.`);
      end(); // A new compact from the queued turn replaces the earlier request.
      queued = false;
      pending = { id: randomUUID(), input: ctx.hasPendingMessages() ? 'queued' : undefined };
      pi.events.emit('bitter-pi:workflow:start', { sessionId, id: pending.id });
      return { content: [{ type: 'text', text: 'Compaction requested at the end of this run.' }], details: {}, terminate: true };
    },
  });

  pi.on('turn_start', () => {
    // Pi drains its queues even after terminate. That turn replaces the resume,
    // not the cut at settlement (unless Pi already tried a threshold cut).
    if (pending?.input && pending.result === undefined) {
      pending.input = 'delivered';
      return;
    }
    // Steering can supersede the continuation. Check a sent failure at message_end.
    if (pending?.sent && pending.result?.valid) return;
    end(pending?.sent ? pending.result?.outcome : 'cancelled');
  });
  pi.on('message_end', ({ message }, ctx) => {
    if (!pending?.sent || !pending.result?.valid || message.role !== 'custom' || message.customType !== 'bitter-pi:compact') return;
    if (!ctx.signal?.aborted && pending.result.valid()) return end(pending.result.outcome);
    // Pi persists even an aborted turn's initial messages. Never leave a stale
    // instruction to continue on a different branch.
    ctx.abort();
    end();
    return { message: { ...message, content: cancelled } };
  });
  pi.on('session_tree', () => end());
  // Pi may already compact at the threshold before reaching agent_settled,
  // or recheck before starting the resumed turn. Report the final result.
  pi.on('session_compact', () => { if (pending) pending.result = success; });
  pi.on('session_compact_failed', (event, ctx) => {
    if (!pending) return;
    const { retained } = pending;
    pending.retained = undefined; // Another extension may veto the next attempt.
    if (event.aborted && usable(retained)) pending.result = retained;
    else if (!event.aborted) pending.result = failure(event.errorMessage || 'Compaction failed.');
    else {
      pending.result = null;
      // A steer can start before the continuation. Never send it on a changed branch.
      if (pending.sent || (retained && event.reason === 'threshold')) ctx.abort();
    }
  });
  pi.on('before_agent_start', event => {
    if (pending?.sent && event.messageType === 'custom' && event.message.customType === 'bitter-pi:compact')
      event.message.content = pending.result?.content ?? cancelled;
  });
  // Pi resolves deferred commands again after settlement. If ours became
  // ambiguous, consume it rather than submitting control text as a user prompt.
  // Real input supersedes it even if preflight fails before turn_start.
  pi.on('input', event => {
    // A previous cut's command can arrive after a replacement cut has already
    // ended. Never turn ambiguous extension control text into a model prompt.
    if (event.source === 'extension' && event.text === `/${dispatch}`) {
      if (!queued) return { action: 'handled' };
      end();
      queued = false;
      finish();
      return { action: 'handled' };
    }
    if (queued) end();
  });
  pi.registerCommand(dispatch, {
    description: 'Bitter Pi runs this automatically to resume the agent after compaction.',
    async handler(_args, ctx) {
      if (!queued) return;
      queued = false;
      if (!pending) return finish();
      if (!ctx.isIdle()) await ctx.waitForIdle(); // A /tree veto leaves the same branch.
      if (!pending || !usable(pending.result) || !ctx.isIdle()) { finish(); return end(); }
      pending.sent = true;
      const final = chain ??= { ...Promise.withResolvers<void>(), ctx };
      pi.sendMessage({ customType: 'bitter-pi:compact', content: pending.result.content, display: false }, { triggerTurn: true });
      await final.promise;
    },
  });
  pi.on('agent_settled', async (event, ctx) => {
    const request = pending;
    if (!request) return finish();
    try {
      if (event.aborted || !ctx.isIdle()) return;
      if (request.result === undefined) await new Promise<void>(resolve => {
        ctx.compact({ onComplete: () => resolve(), onError: () => resolve() });
      });
      // Queue behind prompts submitted at compaction_end. Steering and follow-ups
      // queued during manual compaction need this turn for Pi to deliver them.
      if (request.input === 'delivered' && !ctx.hasPendingMessages()) return;
      if (pending === request && usable(request.result) && available()) {
        queued = true;
        pi.sendUserMessage(`/${dispatch}`, { expandPromptTemplates: true });
      }
    } finally {
      if (!queued) { finish(); end(); }
    }
  });
}
