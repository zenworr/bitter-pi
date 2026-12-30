import { getCurrentTools, toToolDeclaration } from '@earendil-works/pi-ai';
import {
  buildSessionProjection,
  estimateTokens,
  type CompactionEntry,
  type ContextWithSystemEvent,
  type ExtensionAPI,
  type ExtensionContext,
  type SessionEntry,
  type ToolInfo,
} from '@earendil-works/pi-coding-agent';
import {
  checkpoint,
  compact,
  deferred,
  handoff,
  HandoffUnavailable,
  nativeModel,
  readable,
  rejected,
  restore,
  route,
} from './native.ts';
import { ancestors } from '../shared/branch.ts';
import { addHistoryNote } from '../shared/history-note.ts';
import { addMeters, sessionStatus } from '../shared/meter.ts';
import { replayFacts } from '../shared/compaction-facts.ts';
import { onDispose } from '../shared/session-close.ts';

type Checkpoint = NonNullable<ReturnType<typeof checkpoint>>;
// null: ordinary Pi context; a string explains why this branch cannot be replayed.
type Replay = { leaf: string | null; saved: Checkpoint | null | string };
const handoffType = 'native-compaction:handoff';
const rejectedType = 'native-compaction:rejected';

// Walk back to the newest cut. Edits to the visible tail (including Pi hiding a
// failed attempt) are safe. An edit still unresolved at the boundary is not.
function lookup(path: Iterable<SessionEntry>, cache?: Replay) {
  const edited = new Set<string>();
  let cut: CompactionEntry | undefined;
  let cached: { id: string; summary: string } | undefined;
  let disabled: string | undefined;
  for (const e of path) {
    if (!cut) {
      // Without a native cut, edits and recovery records cannot change the result.
      if (e.id === cache?.leaf && (cache.saved === null || (!cached && !disabled && !edited.size))) return cache.saved;
      if (e.type === 'context_edit') edited.add(e.targetId);
      if (e.type === 'custom' && e.customType === rejectedType) disabled ??= (e.data as { id: string })?.id;
      if (!cached && e.type === 'custom' && e.customType === handoffType) cached = e.data as typeof cached;
      if (e.type === 'compaction') {
        if (!(e.details as { native?: string } | undefined)?.native) return null;
        cut = e;
      }
    }
    if (edited.size) edited.delete(e.id);
    if (cut && e.id === cut.firstKeptEntryId) {
      // An edit to the archived prefix invalidates derived text as well as native data.
      if (edited.size) return invalidBranch;
      const saved = checkpoint(cut);
      if (!saved) return invalidBranch;
      saved.disabled ||= disabled === cut.id;
      if ('item' in saved.window) {
        if (cached?.id === cut.id && readable(cached.summary)) saved.summary = cached.summary;
        if (saved.disabled && !readable(saved.summary)) return disabled === cut.id ? rejectedBranch : invalidBranch;
      }
      return saved;
    }
  }
  // A dangling boundary cannot prove the summary still reflects the branch.
  return cut ? invalidBranch : null;
}

// Validate both hook inputs before replacing the encrypted placeholder. A
// cached handoff lives in a separate entry, never in the projected summary.
function matches(saved: Checkpoint | null, summary?: string) {
  if (!saved) return summary !== deferred;
  return summary === ('item' in saved.window ? deferred : saved.summary);
}

// Only inspect new entries. Ordinary turns can follow the snapshot, but edits,
// another cut, route changes or leaving the branch invalidate its prefix.
function changesSince(sm: ExtensionContext['sessionManager'], anchor: string, allowSystem = false, cut?: string) {
  if (sm.getLeafId() === anchor) return;
  let modelChanged = false;
  for (const e of ancestors(sm)) {
    if (e.id === anchor) return modelChanged ? 'model' : undefined;
    // Same-ID endpoint switches are persisted but do not emit model_select.
    if (e.type === 'model_change') modelChanged = true;
    if (
      (e.type === 'compaction' && e.id !== cut) ||
      e.type === 'context_edit' ||
      (!allowSystem && e.type === 'message' && e.message.role === 'system')
    )
      return 'branch';
  }
  return 'branch';
}

// Pi's transcript may refer to extensions that disappeared or changed schema.
// Fold the same tool deltas for chat and compaction, even when the last change
// falls in the retained tail. Only declarations, never tail content, move up.
type Messages = ContextWithSystemEvent['messages'];
function projectTools(registry: ToolInfo[], messages: Messages, all = messages, active?: Set<string>) {
  const registered = new Map(registry.map((t) => [t.name, t]));
  const tools = getCurrentTools(all).flatMap((t) => {
    if (active && !active.has(t.name)) return [];
    const live = registered.get(t.name);
    if (!live) return [];
    // getAllTools() omits constrainedSampling and returns pre-loadout descriptions.
    // Rebuilding an unchanged declaration changes the provider's cache key.
    // Only refresh a stale schema (e.g. /compact before the first turn after reload).
    if (active && JSON.stringify(t.parameters) !== JSON.stringify(live.parameters)) return [toToolDeclaration(live)];
    return [t];
  });
  let head = true;
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i];
    if (m.role !== 'system') continue;
    const { toolsAdded, toolsRemoved, ...rest } = m;
    messages[i] = head && tools.length ? { ...rest, toolsAdded: tools } : rest;
    head = false;
  }
}

// Claude Code drops blank input blocks when building conversation frames.
function conversationMessage(m: Messages[number]) {
  if (m.role === 'system') return false;
  if (m.role === 'bashExecution') return !m.excludeFromContext;
  if (m.role !== 'user' && m.role !== 'custom') return true;
  return typeof m.content === 'string' ? !!m.content.trim() : m.content.some(c => c.type !== 'text' || c.text.trim());
}

type Loadout = { hiddenTools: string[]; forceSystemPrompt?: string };
function nativePrefix(
  pi: ExtensionAPI,
  path: SessionEntry[],
  provider: string,
  keep: number,
  meter: boolean,
  previousSummary?: string,
  loadout?: Loadout,
) {
  // Project only the active range, not months of archived messages.
  const last = path.findLast(e => e.type === 'compaction');
  const boundary = last ? path.findLastIndex(e => e.id === last.firstKeptEntryId) : 0;
  const range = boundary > 0 ? path.slice(boundary) : path;
  // Supply the same index to both path walks in Pi's projection.
  const byId = new Map<string, SessionEntry>();
  for (const e of range) byId.set(e.id, e);
  const { entries, messages: all } = buildSessionProjection(range, undefined, byId);
  // Direct requests bypass Pi's context hook. Use the same handoff as its text summarizer.
  const summary = entries[0]?.messages.find((m) => m.role === 'compactionSummary');
  if (summary && previousSummary) summary.summary = previousSummary;
  // Keep whole replies, including reasoning and tool results. Extend the tail
  // through any user messages that fit, never into the middle of a tool batch.
  let remaining = keep,
    cut = -1,
    later = -1,
    spare = 0,
    insideTools = false;
  for (let i = entries.length - 1; i >= 0; i--) {
    const { messages } = entries[i];
    for (const m of messages) remaining -= estimateTokens(m);
    const role = messages[0]?.role;
    if (role === 'toolResult') insideTools = true;
    if (role === 'assistant') {
      insideTools = false;
      cut = i;
    } else if (role === 'user' && remaining >= 0 && !insideTools) {
      later = cut;
      spare = remaining;
      cut = i;
    }
    if (remaining <= 0 && cut >= 0) break;
  }
  if (remaining > 0 || cut <= 0) return;
  // An exact fit or a system patch can leave Claude with an assistant prefill.
  // Keep the preceding reply if it fits too (Pi folds system updates into the
  // checkpoint head). Otherwise move to the next whole user message or reply.
  const claude = provider === 'anthropic' || provider === 'claude-code';
  if (claude && entries[cut].messages[0].role === 'user') {
    for (let i = cut - 1; i >= 0; i--) {
      const m = entries[i].messages[0];
      if (!m || !conversationMessage(m)) continue;
      if (m.role === 'assistant') {
        // A projected Session reading already ends the prefix with user input.
        const reading = meter && addMeters(summary ? [summary, m] : [m])?.messages.at(-1)?.role === 'custom';
        if (!reading) cut = estimateTokens(m) <= spare ? i : later;
      }
      break;
    }
    if (cut <= 0) return;
  }
  // Pi already flattened the projection. Count back over the short retained tail.
  let end = all.length;
  for (let i = cut; i < entries.length; i++) end -= entries[i].messages.length;
  let prefix = all.slice(0, end);
  if (!prefix.some((m) => m.role === 'user' || m.role === 'toolResult')) return;

  // Pi projects a forced prompt onto one head without recording it in the journal.
  if (loadout?.forceSystemPrompt !== undefined) {
    prefix = prefix.filter(m => m.role !== 'system');
    prefix.unshift({ role: 'system', content: loadout.forceSystemPrompt, timestamp: Date.now() });
  }
  const system = prefix.some(m => m.role === 'system');
  const registry = system || summary ? pi.getAllTools() : [];
  if (system) {
    const active = new Set(pi.getActiveTools());
    for (const name of loadout?.hiddenTools ?? []) active.delete(name);
    projectTools(registry, prefix, all, active);
  }
  if (summary) addHistoryNote(pi, prefix, registry);
  if (system) {
    // The first retained response can carry a prompt update that preceded it.
    prefix.push(all[end]);
    replayFacts(prefix);
    prefix.pop();
  }
  if (meter) prefix = addMeters(prefix)?.messages ?? prefix;
  if (claude) {
    const last = prefix.findLast(conversationMessage);
    if (!last || last.role === 'assistant') return;
  }
  return { messages: prefix, firstKeptEntryId: entries[cut].sourceEntry.id };
}

const goBack = 'Open /tree in Pi and select a message from before the conversation was compacted.';
const invalidBranch = `Checkpoint unavailable on this branch. Pi stopped to avoid sending a request without earlier messages. ${goBack}`;
const rejectedBranch = 'The provider rejected the encrypted checkpoint. There’s no saved text summary, so Pi can’t retry from here. Open /tree and select the last good reply before the rejection. If the provider rejects it again, select a message from before compaction.';
const changedDuringCompaction = 'The conversation changed, so Pi stopped compaction. Use /compact in Pi to try again.';

function unavailable(error?: Error | { rejected: string | undefined }) {
  if (error && 'rejected' in error) return `${rejectedBranch}\n${error.rejected}`;
  const reason = error ? `: ${error.message}\n` : '. ';
  return `Couldn’t get a text summary of the earlier conversation from the original model${reason}Pi stopped. If you lost access to the model, restore access and retry. To continue without this checkpoint: ${goBack}`;
}

// Pi can warm the cache after a reload with the request from the last turn. The
// session manager outlives this module, so carry that turn's route and branch over.
// A prompt can start during the reload; its turn must not inherit them.
const key = Symbol.for('bitter-pi:checkpoints:reload');
type Turn = { route?: string; leaf: string | null; end: string | null; loadout?: Loadout };
const turns: WeakMap<object, Turn> = Reflect.get(process, key) ?? new WeakMap();
Reflect.set(process, key, turns);

export default function checkpoints(pi: ExtensionAPI) {
  // Pi applies loadout visibility (e.g. Code Mode only) after context hooks,
  // not in the stored transcript used by a direct compaction request.
  let loadout: Loadout | undefined;
  pi.on('before_agent_start', ({ systemPromptOptions }, ctx) => {
    // The continuation was cancelled, so this unrelated prompt can compact again.
    if (postponed?.resuming && !compactRequested(ctx)) postponed = undefined;
    // Pi finalizes this object after all before_agent_start listeners return.
    loadout = systemPromptOptions;
  });
  let active: Replay | undefined;
  let lifetime = new AbortController();
  let inserted: Checkpoint | undefined;
  let offRetry: (() => void) | undefined;
  // Pi checks the threshold after every turn. After a temporary failure, keep using
  // this checkpoint without paying for another attempt until the run settles.
  // A failed standalone compact() keeps this through its settlement and resumed turn.
  let postponed: { id: string; resuming: boolean; notice?: string; projected?: boolean } | undefined;
  // A model or tree change cancels the proof, not the obligation to check it.
  let verifyNext: (() => boolean) | undefined;

  function clearReplay() {
    handoffError = postponed = inserted = undefined;
    clearRetry();
  }
  function cancel() {
    clearReplay();
    lifetime.abort();
    lifetime = new AbortController();
  }
  function clearRetry() {
    offRetry?.();
    offRetry = undefined;
  }
  function reset() {
    cancel();
    active = undefined;
  }
  pi.on('session_tree', reset);
  pi.on('session_compact', ({ fromExtension, reason }, ctx) => {
    verifyNext = undefined;
    reset();
    // Pi checks a virtual model's physical threshold after turn_start and
    // rebuilds the request. Accept just that text cut on the prepared branch.
    if (!fromExtension && reason === 'threshold' && ctx.model?.api === 'pi-virtual' && preparedLeaf) {
      // An earlier observer may already have appended entries after the cut.
      for (const cut of ancestors(ctx.sessionManager)) {
        if (cut.id === preparedLeaf) break;
        if (cut.type !== 'compaction') continue;
        if (!changesSince(ctx.sessionManager, preparedLeaf, true, cut.id)) preparedLeaf = cut.id;
        break;
      }
    }
    if (!fromExtension) return;
    // Pi finds the event's entry by summary, which every encrypted checkpoint shares.
    for (const e of ancestors(ctx.sessionManager)) {
      if (e.type !== 'compaction') continue;
      if (checkpoint(e)) changed(ctx, e.id, 'saved');
      return;
    }
  });
  let owner = {};
  function close() {
    owner = {};
    cancel();
  }
  pi.on('session_shutdown', close);
  pi.on('model_select', () => {
    // New requests must use the new route. A summary already has its own model.
    turnRoute = undefined;
    clearReplay();
  });

  function changed(ctx: ExtensionContext, id: string, state: 'saved' | 'summarized') {
    pi.events.emit('bitter-pi:checkpoints:changed', { sessionId: ctx.sessionManager.getSessionId(), id, state });
  }

  // Whether Session still has to resume the model after a standalone compact().
  function compactRequested(ctx: ExtensionContext) { return sessionStatus(pi, ctx) === true; }

  function current(ctx: ExtensionContext) {
    const leaf = ctx.sessionManager.getLeafId();
    if (active?.leaf !== leaf) active = { leaf, saved: lookup(ancestors(ctx.sessionManager), active) };
    return active.saved;
  }

  function replayable(ctx: ExtensionContext, id: string, tokens: number) {
    const now = current(ctx), live = nativeModel(ctx);
    return !!now && typeof now !== 'string' && now.id === id && !now.disabled && !!live && now.native === route(live) && tokens < live.contextWindow;
  }

  // Keep only the cut and branch IDs, not the compaction preparation. Pi can
  // update the system prompt and prune visible tool results before the turn.
  function replayGuard(ctx: ExtensionContext, id: string, anchor: string, signal: AbortSignal, tokens: number) {
    return () => {
      if (signal.aborted || !replayable(ctx, id, tokens)) return false;
      for (const e of ancestors(ctx.sessionManager)) {
        if (e.id === anchor) return true;
        // Pi records even a reselection. replayable() checks the live route.
        if (e.type === 'compaction' || e.type === 'branch_summary' ||
            (e.type === 'message' && e.message.role !== 'system' && e.message.role !== 'bashExecution')) return false;
        if (e.type === 'context_edit') {
          const target = ctx.sessionManager.getEntry(e.targetId);
          // Replacing a visible result preserves the tool pair; deleting it does not.
          if (!e.replacement || target?.type !== 'message' || target.message.role !== 'toolResult') return false;
        }
      }
      return false;
    };
  }

  // A disposed SDK session need not emit session_shutdown. Never let a late
  // response publish a handoff or commit a cut after disposal or navigation.
  function operation(ctx: ExtensionContext, signal?: AbortSignal) {
    const session = owner, sm = ctx.sessionManager;
    const id = sm.getSessionId(), leaf = sm.getLeafId();
    const release = onDispose(pi, id, close);
    // A cancelled request can still report usage. Pi can only append it to
    // the selected branch, never to the original branch while it is inactive.
    const appendUsage: ExtensionAPI['appendUsage'] = record => {
      if (session !== owner || sm.getSessionId() !== id) return;
      for (const e of ancestors(sm)) {
        if (e.id === leaf) return pi.appendUsage(record);
      }
    };
    return { signal: signal ? AbortSignal.any([lifetime.signal, signal]) : lifetime.signal, appendUsage, release };
  }

  // Share work only between readers of the same branch snapshot.
  const pending = new WeakMap<Checkpoint, { signal: AbortSignal; task: ReturnType<typeof generate> }>();
  async function portable(ctx: ExtensionContext, saved: Checkpoint, signal?: AbortSignal) {
    if (signal?.aborted) return;
    if (readable(saved.summary)) return saved.summary;
    const existing = pending.get(saved);
    if (existing && !existing.signal.aborted) return existing.task;
    // Escape can be followed by a resubmission before the cancelled transport settles.
    const op = operation(ctx, signal);
    ctx.ui.setWorkingMessage('Asking the original model for a summary…');
    const task = generate(ctx, saved, op).finally(() => {
      op.release();
      if (pending.get(saved)?.task !== task) return;
      pending.delete(saved);
      ctx.ui.setWorkingMessage();
    });
    pending.set(saved, { signal: op.signal, task });
    return task;
  }
  async function generate(ctx: ExtensionContext, saved: Checkpoint, op: ReturnType<typeof operation>) {
    try {
      const summary = await handoff(pi, ctx, saved, op);
      if (op.signal.aborted || current(ctx) !== saved) return;
      if (!summary) return;
      if (typeof summary !== 'string') {
        pi.appendEntry(rejectedType, { id: saved.id });
        return summary;
      }
      pi.appendEntry(handoffType, { id: saved.id, summary });
      active = undefined;
      changed(ctx, saved.id, 'summarized');
      return summary;
    } catch (error) {
      return error instanceof Error ? error : new Error(String(error));
    }
  }

  // before_provider_request supplies only the payload. ctx.model is the live selection, not the bound target.
  let turnRoute: string | undefined;
  let preparedLeaf: string | null = null;
  function routeChanged(ctx: ExtensionContext) {
    if (ctx.model && turnRoute === route(ctx.model)) return false;
    ctx.ui.notify('Model changed before Pi sent this request, so Pi stopped. Try again in Pi with the selected model.', 'warning');
    ctx.abort();
    return true;
  }
  function branchChanged(ctx: ExtensionContext) {
    const change = preparedLeaf && changesSince(ctx.sessionManager, preparedLeaf, true);
    if (change === 'model') turnRoute = undefined;
    if (change !== 'branch') return false;
    ctx.ui.notify('Conversation changed before Pi sent this request, so Pi stopped. Check the current branch, then resend your message if needed.', 'warning');
    ctx.abort();
    return true;
  }
  let handoffError: string | undefined;
  async function chatSummary(ctx: ExtensionContext, saved: Checkpoint, turnAnchor?: string | null) {
    const controller = lifetime;
    const summary = await portable(ctx, saved, ctx.signal);
    if (typeof summary === 'string') return summary;
    if (!controller.signal.aborted && !ctx.signal?.aborted) {
      // Only turn_start can still bind the request to the original model.
      if (turnAnchor && summary instanceof HandoffUnavailable && ctx.model && saved.native === route(ctx.model) &&
          !saved.disabled && current(ctx) === saved && changesSince(ctx.sessionManager, turnAnchor) !== 'branch') return;
      const reason = unavailable(summary);
      if (turnAnchor) handoffError = reason;
      ctx.ui.notify(reason, 'error');
    }
    ctx.abort();
  }
  pi.on('context_with_system', async ({ messages }, ctx) => {
    if (ctx.signal?.aborted || branchChanged(ctx)) return;
    // Ordinary turns need only one scan, no tool registry or transcript copies.
    let message, system = false, refresh = false;
    for (let i = 0; i < messages.length; i++) {
      const m = messages[i];
      if (m.role === 'compactionSummary') message ??= m;
      if (m.role !== 'system') continue;
      if (m.toolsRemoved?.length || (system && m.toolsAdded?.length)) refresh = true;
      system = true;
    }
    if (refresh) projectTools(pi.getAllTools(), messages);
    const saved = current(ctx);
    if (typeof saved === 'string' || !matches(saved, message?.summary) || (saved && !ctx.model)) {
      ctx.ui.notify(typeof saved === 'string' ? saved : invalidBranch, 'error');
      return ctx.abort();
    }
    if (!saved || !message || !ctx.model || (ctx.signal && routeChanged(ctx))) return;
    if (!('item' in saved.window)) return;
    if (saved.disabled || saved.native !== route(ctx.model)) {
      // SDK callers can also build a context outside a turn.
      const summary = readable(saved.summary) ? saved.summary : await chatSummary(ctx, saved);
      if (summary) message.summary = summary;
    } else if (ctx.signal && postponed?.id === saved.id && postponed.notice) {
      // Project once on the next live request, not in the journal or an idle preview.
      // New input (including steering) still has the last word.
      let at = messages.length;
      while (at && messages[at - 1].role === 'user') at--;
      messages.splice(at, 0, { role: 'custom', customType: 'bitter-pi:compact', display: false,
        content: `[Pi] ${postponed.notice}`, timestamp: Date.now() });
      postponed.projected = true;
    }
  });
  pi.on('agent_settled', event => {
    handoffError = undefined;
    verifyNext = undefined;
    clearRetry();
    if (event.aborted || !postponed?.resuming) postponed = undefined;
    if (loadout) loadout = { hiddenTools: loadout.hiddenTools };
  });
  pi.on('session_shutdown', ({ reason }, ctx) => {
    if (reason !== 'reload') return;
    turns.set(ctx.sessionManager, { route: turnRoute, leaf: preparedLeaf, end: ctx.sessionManager.getLeafId(), loadout });
  });
  pi.on('session_start', ({ reason }, ctx) => {
    verifyNext = undefined;
    reset();
    loadout = undefined;
    const turn = turns.get(ctx.sessionManager);
    turns.delete(ctx.sessionManager);
    if (reason === 'reload' && turn && !ctx.signal && turn.end === ctx.sessionManager.getLeafId())
      ({ route: turnRoute, leaf: preparedLeaf, loadout } = turn);
  });
  pi.on('turn_start', async (_, ctx) => {
    // A pre-prompt veto still starts a turn, with its signal already aborted.
    if (!ctx.signal?.aborted) handoffError = undefined;
    inserted = undefined;
    const check = verifyNext;
    verifyNext = undefined;
    if (check && !check()) {
      turnRoute = undefined;
      if (!ctx.signal?.aborted) ctx.ui.notify('Pi stopped before resuming with the previous checkpoint. Check the current branch and model, then resend any missing instructions.', 'warning');
      return ctx.abort();
    }
    if (postponed) postponed.resuming = false;
    // Pi binds the request model after turn_start but before context_with_system.
    // Finish a slow handoff here so a selection during it applies to this request.
    const saved = current(ctx);
    if (saved && typeof saved !== 'string' && 'item' in saved.window && !readable(saved.summary) &&
        ctx.model && saved.native !== route(ctx.model)) await chatSummary(ctx, saved, ctx.sessionManager.getLeafId());
    preparedLeaf = ctx.sessionManager.getLeafId();
    turnRoute = ctx.model && route(ctx.model);
  });
  pi.on('before_provider_request', ({ payload }, ctx) => {
    if (!ctx.model || ctx.signal?.aborted || branchChanged(ctx)) return;
    const saved = current(ctx);
    if (typeof saved === 'string') {
      ctx.ui.notify(saved, 'error');
      return ctx.abort();
    }
    if (!saved || routeChanged(ctx)) return;
    const sent = restore(ctx, payload, ctx.model, saved);
    if (sent === false) {
      ctx.ui.notify('Pi stopped because it couldn’t add the earlier conversation to this request. Check whether another extension changed the request.', 'error');
      return ctx.abort();
    }
    inserted = sent;
    return payload;
  });

  pi.on('message_end', ({ message }, ctx) => {
    // Session already delivered the notice on a compact() continuation. Queued
    // input can start a turn instead, without that message.
    if (postponed && message.role === 'custom' && message.customType === 'bitter-pi:compact' && message.content === postponed.notice)
      postponed.notice = undefined;
    if (message.role !== 'assistant') return;
    // Building the request doesn't mean it reached the model. Pi can retry it.
    if (postponed?.projected) {
      postponed.projected = false;
      if (message.stopReason !== 'error' && message.stopReason !== 'aborted') postponed.notice = undefined;
    }
    // Headless workers collect the abort message, not UI notifications.
    if (handoffError && message.stopReason === 'aborted') {
      const errorMessage = handoffError;
      handoffError = undefined;
      return { message: { ...message, errorMessage } };
    }
    if (inserted && rejected(message, inserted)) {
      const { id } = inserted;
      // Pi replaces message_end results in place. Recheck the persisted failure
      // before disabling replay, but before Pi drains any queued steering.
      offRetry = pi.on('turn_end', (event, ctx) => {
        clearRetry();
        const { message: persisted, messageEntryId } = event;
        const failed = event.context.contextEntries.findLast(e => e.sourceEntry.id === messageEntryId);
        const saved = current(ctx);
        if (event.outcome !== 'error' || persisted.role !== 'assistant' || failed?.messages[0] !== persisted ||
            ctx.signal?.aborted || branchChanged(ctx) || !ctx.model || route(ctx.model) !== turnRoute ||
            !saved || typeof saved === 'string' || saved.id !== id || !rejected(persisted, saved)) return;
        const entries = [...event.entries, { type: 'custom' as const, customType: rejectedType, data: { id } }];
        if (!readable(saved.summary)) {
          ctx.ui.notify(rejectedBranch, 'error');
          ctx.abort();
          return { entries };
        }
        // Pi omits its own retry attempts, including cancelled ones. Only edit
        // a failure still in context; a queued turn may already have used text.
        offRetry = pi.on('agent_before_settle', (event, ctx) => {
          clearRetry();
          const saved = current(ctx);
          if (!ctx.model || route(ctx.model) !== turnRoute || !saved || typeof saved === 'string' || saved.id !== id || !saved.disabled) return;
          const failed = event.context.contextEntries.findLast(e => e.sourceEntry.id === messageEntryId);
          if (failed?.messages[0] !== persisted) return;
          const retry = event.outcome === 'error' && inserted?.id === id;
          if (retry) ctx.ui.notify('The provider rejected the checkpoint. Retrying once with the saved text summary.', 'warning');
          return {
            entries: [...event.entries, { type: 'context_edit', targetId: messageEntryId, replacement: null }],
            continue: retry || event.continue,
          };
        });
        return { entries };
      });
    }
  });

  pi.on('session_before_compact', async (event, ctx) => {
    // A wait or veto here can delay or skip Computer’s own compaction hook.
    pi.events.emit('bitter-pi:before-checkpoint', ctx.signal);
    const { preparation, signal, customInstructions, willRetry, reason } = event;
    // Pi checks the threshold before it allows the failed turn to settle.
    if (reason === 'threshold' && offRetry && inserted) return { cancel: true };
    if (signal.aborted) return { cancel: true };
    const session = owner, controller = lifetime;
    function stop(message = invalidBranch) {
      if (session !== owner) return { cancel: true };
      if (!controller.signal.aborted && !signal.aborted) {
        if (reason !== 'manual' && !ctx.signal?.aborted) handoffError = message;
        ctx.ui.notify(message, 'error');
      }
      // Cancelling just pre-prompt compaction lets the same prompt request a second handoff.
      if (reason !== 'manual') ctx.abort();
      return { cancel: true };
    }
    const model = nativeModel(ctx);
    const state = current(ctx);
    if (typeof state === 'string') return stop(state);
    const saved = state;
    const anchor = event.branchEntries.at(-1)?.id;
    if (!anchor || !matches(saved, preparation.previousSummary)) return stop();

    // Chat can still replay this checkpoint, so a skipped cut loses nothing.
    function canPostpone() {
      return (reason === 'threshold' || (reason === 'manual' && compactRequested(ctx))) &&
        !willRetry && !customInstructions && !!saved && 'item' in saved.window && replayable(ctx, saved.id, preparation.tokensBefore);
    }

    // Pi reports every veto as a cancellation. Tell Session this one is a failure
    // it can resume from, for as long as the checkpoint stays usable.
    const postpone = (pause: NonNullable<typeof postponed>) => {
      postponed = pause;
      const { id, resuming, notice } = pause;
      const check = replayGuard(ctx, id, anchor, op.signal, preparation.tokensBefore);
      // Steering can supersede Session before the next turn is bound.
      if (reason === 'threshold') verifyNext = check;
      if (resuming) pi.events.emit('bitter-pi:checkpoints:retained', { sessionId: ctx.sessionManager.getSessionId(), valid: check, notice });
      return { cancel: true };
    };

    const op = operation(ctx, signal);
    const valid = () => !op.signal.aborted && changesSince(ctx.sessionManager, anchor) !== 'branch';
    // Pi's text summarizer reads preparation directly, not the context hook.
    async function prepareText(mayPostpone: boolean) {
      if (!saved || preparation.previousSummary !== deferred) return;
      const summary = await portable(ctx, saved, op.signal);
      if (mayPostpone && summary instanceof HandoffUnavailable && valid() && canPostpone()) {
        // Some providers include the whole HTTP body. Keep it in the UI, not
        // in a nearly full context window.
        const reason = summary.message.length > 512 ? summary.message.slice(0, 512) + '…' : summary.message;
        const pause = preparation.settings.enabled ? ' Automatic attempts resume next run or when the window fills.' : '';
        const notice = `Compaction failed: ${reason}\nThe earlier context is unchanged.${pause}`;
        const veto = postpone({ id: saved.id, resuming: compactRequested(ctx), notice });
        ctx.ui.notify(`Couldn’t compact the conversation: ${summary.message}\nPi kept the previous checkpoint. It can try again on your next prompt or if the context fills up.`, 'warning');
        return veto;
      }
      if (typeof summary !== 'string') return stop(unavailable(summary));
      if (!valid()) return stop(changedDuringCompaction);
      preparation.previousSummary = summary;
    }
    try {
      if (!valid()) return stop(changedDuringCompaction);
      // Pi can recheck the threshold before the resumed turn. Don't pay again for
      // the same request, but let a later compact() make its own attempt.
      if (saved && postponed?.id === saved.id && postponed.resuming === compactRequested(ctx) && canPostpone())
        return postpone(postponed);
      if (willRetry || customInstructions || !model) return await prepareText(false);
      const replay = saved && !saved.disabled && saved.native === route(model) ? saved : null;
      if (saved && !replay) {
        const failure = await prepareText(false);
        if (failure) return failure;
        if (!valid()) return { cancel: true };
      }
      const keep = preparation.settings.keepRecentTokens;
      const previousSummary = preparation.previousSummary;
      const prefix = nativePrefix(pi, event.branchEntries, model.provider, keep, sessionStatus(pi, ctx) !== undefined, previousSummary, loadout);
      if (!prefix) return await prepareText(true);
      const value = await compact(pi, ctx, model, prefix.messages, replay, keep, op);
      if (!valid()) return { cancel: true };
      if (!value?.details) {
        // Discard the responder's output. Only an unchanged text handoff or
        // the verified content of a signed block can feed Pi's text summary.
        if (value?.routed && saved) {
          const encryptedRoute = 'item' in saved.window && saved.native === route(model);
          if (encryptedRoute || !value.authorized || !readable(previousSummary) || preparation.previousSummary !== previousSummary)
            return stop(`${value.routed}. The earlier checkpoint was kept. Try again or switch models.`);
        }
        const rejection = value?.rejected && `The provider rejected the earlier checkpoint: ${value.rejected}`;
        if (value?.rejected && saved) {
          pi.appendEntry(rejectedType, { id: saved.id });
          if (!readable(saved.summary)) return stop(`${rejectedBranch}\n${value.rejected}`);
        }
        const reason = value?.failed ? `Provider compaction failed: ${value.failed}`
          : rejection || value?.routed || 'The provider didn’t return a usable checkpoint';
        ctx.ui.notify(`${reason}\nTrying a Pi text summary instead. Extra charges may apply.`, 'warning');
        return await prepareText(!value?.failed || value.transient === true);
      }
      return { compaction: { ...value, firstKeptEntryId: prefix.firstKeptEntryId, tokensBefore: preparation.tokensBefore } };
    } catch (error) {
      // Pi logs thrown extension errors and otherwise proceeds with its default
      // summarizer, which must never see a placeholder or an unverified route.
      return stop(`Compaction failed: ${error instanceof Error ? error.message : String(error)}\n${reason === 'manual' ? 'Pi did not compact the conversation.' : 'Pi stopped the current request.'}`);
    } finally {
      op.release();
    }
  });
}
