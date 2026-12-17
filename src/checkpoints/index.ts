import { getCurrentTools, registerSessionResourceCleanup, toToolDeclaration, type Api, type Model, type SystemMessage } from '@earendil-works/pi-ai';
import {
  buildSessionProjection,
  convertToLlm,
  estimateTokens,
  type CompactionEntry,
  type ContextWithSystemEvent,
  type ExtensionAPI,
  type ExtensionContext,
  type SessionEntry,
} from '@earendil-works/pi-coding-agent';
import {
  billingStop,
  checkpoint,
  compact,
  deferred,
  handoff,
  nativeModel,
  readable,
  rejected,
  restore,
  route,
} from './native.ts';
import { ancestors } from '../shared/branch.ts';
import { addHistoryNote } from '../shared/history-note.ts';

type Checkpoint = NonNullable<ReturnType<typeof checkpoint>>;
// null: ordinary Pi context; false: an unsafe native cut must stop the request.
type Replay = { leaf: string | null; saved: Checkpoint | null | false };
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
      if (e.id === cache?.leaf && !cached && !disabled && !edited.size) return cache.saved;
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
      if (edited.size) return false;
      const saved = checkpoint(cut);
      if (!saved) return false;
      saved.disabled ||= disabled === cut.id;
      if ('item' in saved.window) {
        if (cached?.id === cut.id && readable(cached.summary)) saved.summary = cached.summary;
        if (saved.disabled && !readable(saved.summary)) return false;
      }
      return saved;
    }
  }
  // A dangling boundary cannot prove the summary still reflects the branch.
  return cut ? false : null;
}

// Validate both hook inputs before replacing the encrypted placeholder. A
// cached handoff lives in a separate entry, never in the projected summary.
function matches(saved: Checkpoint | null, summary?: string) {
  if (!saved) return summary !== deferred;
  return summary === ('item' in saved.window ? deferred : saved.summary);
}

// Only inspect new entries. Ordinary turns can follow the snapshot, but edits,
// another cut, system changes or leaving the branch invalidate its prefix.
function unchanged(sm: ExtensionContext['sessionManager'], anchor: string, allowSystem = false) {
  for (const e of ancestors(sm)) {
    if (e.id === anchor) return true;
    if (
      e.type === 'compaction' ||
      e.type === 'context_edit' ||
      (!allowSystem && e.type === 'message' && e.message.role === 'system')
    )
      return false;
  }
  return false;
}

// Pi's transcript may refer to extensions that disappeared or changed schema.
// Fold the same tool deltas for chat and compaction, even when the last change
// falls in the retained tail. Only declarations, never tail content, move up.
type Messages = ContextWithSystemEvent['messages'];
function projectTools(pi: ExtensionAPI, messages: Messages, all?: Messages, hidden?: string[]) {
  const systems = (all ?? messages).filter((m): m is SystemMessage => m.role === 'system');
  if (!systems.length || (!all && !systems.some((m, i) => m.toolsRemoved?.length || (i && m.toolsAdded?.length)))) return;
  const registered = new Map(pi.getAllTools().map((t) => [t.name, t]));
  const active = all ? new Set(pi.getActiveTools()) : undefined;
  const tools = getCurrentTools(systems).flatMap((t) => {
    if (active && (!active.has(t.name) || hidden?.includes(t.name))) return [];
    const live = registered.get(t.name);
    if (!live) return [];
    // Pi 1.10's registry omits constrainedSampling and loadout descriptions.
    // Rebuilding an unchanged declaration changes the provider's cache key.
    // Only refresh a stale schema (e.g. /compact before the first turn after reload).
    if (all && JSON.stringify(t.parameters) !== JSON.stringify(live.parameters)) return [toToolDeclaration(live)];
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

function nativePrefix(
  pi: ExtensionAPI,
  path: SessionEntry[],
  model: Model<Api>,
  keep: number,
  previousSummary?: string,
  hidden?: string[],
) {
  // Project only the active range, not months of archived messages.
  const last = path.findLast(e => e.type === 'compaction');
  const boundary = last ? path.findLastIndex(e => e.id === last.firstKeptEntryId) : 0;
  const { entries, messages: all } = buildSessionProjection(boundary > 0 ? path.slice(boundary) : path);
  // Direct requests bypass Pi's context hook. Use the same handoff as its text summarizer.
  const summary = entries[0]?.messages.find((m) => m.role === 'compactionSummary');
  if (summary && previousSummary) summary.summary = previousSummary;
  // Retain a whole assistant reply with its reasoning and tool results. If a
  // large result crosses the budget, keep the reply *after* it.
  let remaining = keep,
    cut = -1;
  for (let i = entries.length - 1; i >= 0; i--) {
    const { messages } = entries[i];
    if (messages[0]?.role === 'assistant') cut = i;
    for (const m of messages) remaining -= estimateTokens(m);
    if (remaining <= 0 && cut >= 0) break;
  }
  if (remaining > 0 || cut <= 0) return;
  const prefix = entries.slice(0, cut).flatMap((e) => e.messages);
  if (!prefix.some((m) => m.role === 'user' || m.role === 'toolResult')) return;

  projectTools(pi, prefix, all, hidden);
  if (summary && (model.provider === 'anthropic' || model.provider === 'claude-code')) addHistoryNote(pi, prefix);
  return { messages: convertToLlm(prefix), firstKeptEntryId: entries[cut].sourceEntry.id };
}

const unavailable = 'Native checkpoint unavailable. Restore the original model and access, or resume before this compaction.';

export default function checkpoints(pi: ExtensionAPI) {
  // Pi applies loadout visibility (e.g. Code Mode only) after context hooks,
  // not in the stored transcript used by a direct compaction request.
  let hidden: string[] | undefined;
  pi.on('before_agent_start', ({ systemPromptOptions }) => {
    hidden = systemPromptOptions.hiddenTools;
  });
  let active: Replay | undefined;
  let lifetime = new AbortController();
  let inserted: Checkpoint | undefined;
  let offRetry: (() => void) | undefined;

  function cancel() {
    lifetime.abort();
    lifetime = new AbortController();
    clearRetry();
  }
  function clearRetry() {
    inserted = undefined;
    offRetry?.();
    offRetry = undefined;
  }
  function reset() {
    cancel();
    active = undefined;
  }
  function resetBranch() {
    hidden = undefined;
    reset();
  }
  pi.on('session_start', resetBranch);
  pi.on('session_tree', resetBranch);
  pi.on('session_compact', reset);
  pi.on('session_shutdown', cancel);
  pi.on('model_select', cancel);

  function current(ctx: ExtensionContext) {
    const leaf = ctx.sessionManager.getLeafId();
    if (active?.leaf !== leaf) active = { leaf, saved: lookup(ancestors(ctx.sessionManager), active) };
    return active.saved;
  }

  // A disposed SDK session need not emit session_shutdown. Never let a late
  // response publish a handoff or commit a cut after disposal or navigation.
  function operation(ctx: ExtensionContext, signal?: AbortSignal) {
    const controller = lifetime;
    const sessionId = ctx.sessionManager.getSessionId();
    const release = registerSessionResourceCleanup((id) => {
      if (!id || id === sessionId) controller.abort();
    });
    return { signal: signal ? AbortSignal.any([controller.signal, signal]) : controller.signal, release };
  }

  // Share work only between readers of the same branch snapshot.
  const pending = new WeakMap<Checkpoint, { signal: AbortSignal; task: Promise<string | undefined> }>();
  async function portable(ctx: ExtensionContext, saved: Checkpoint, signal?: AbortSignal) {
    if (signal?.aborted) return;
    if (readable(saved.summary)) return saved.summary;
    const existing = pending.get(saved);
    if (existing && !existing.signal.aborted) return existing.task;
    // Escape can be followed by a resubmission before the cancelled transport settles.
    const op = operation(ctx, signal);
    ctx.ui.setWorkingMessage('Summarizing native checkpoint…');
    const task = generate(ctx, saved, op.signal).finally(() => {
      op.release();
      if (pending.get(saved)?.task !== task) return;
      pending.delete(saved);
      ctx.ui.setWorkingMessage();
    });
    pending.set(saved, { signal: op.signal, task });
    return task;
  }
  async function generate(ctx: ExtensionContext, saved: Checkpoint, signal: AbortSignal) {
    const target = ctx.model && route(ctx.model);
    try {
      const summary = await handoff(pi, ctx, saved, signal);
      if (signal.aborted || !ctx.model || route(ctx.model) !== target || current(ctx) !== saved) return;
      if (summary === false) pi.appendEntry(rejectedType, { id: saved.id });
      if (!summary) return;
      pi.appendEntry(handoffType, { id: saved.id, summary });
      active = undefined;
      return summary;
    } catch {
      // The caller must stop both chat and direct compaction on an incomplete handoff.
      return;
    }
  }

  // Pi 1.10 exposes the live selection, not the physical target, on ordinary requests.
  let turnRoute: string | undefined;
  let preparedLeaf: string | null = null;
  function routeChanged(ctx: ExtensionContext) {
    if (ctx.model && turnRoute === route(ctx.model)) return false;
    ctx.ui.notify('Model changed during request preparation. Retry on the selected model.', 'warning');
    ctx.abort();
    return true;
  }
  function branchChanged(ctx: ExtensionContext) {
    if (!preparedLeaf || unchanged(ctx.sessionManager, preparedLeaf, true)) return false;
    ctx.ui.notify('Branch changed during request preparation. Retry on the selected branch.', 'warning');
    ctx.abort();
    return true;
  }
  pi.on('context_with_system', async ({ messages }, ctx) => {
    if (branchChanged(ctx)) return;
    projectTools(pi, messages);
    const message = messages.find((m) => m.role === 'compactionSummary');
    const saved = current(ctx);
    if (saved === false || !matches(saved, message?.summary) || (saved && !ctx.model)) {
      ctx.ui.notify(unavailable, 'error');
      return ctx.abort();
    }
    if (!saved || !message || !ctx.model || (ctx.signal && routeChanged(ctx))) return;
    if (!('item' in saved.window)) return;
    if (saved.disabled || saved.native !== route(ctx.model)) {
      const summary = await portable(ctx, saved, ctx.signal);
      if (!summary) {
        if (!ctx.signal?.aborted) ctx.ui.notify(unavailable, 'error');
        return ctx.abort();
      }
      message.summary = summary;
    }
  });
  pi.on('turn_start', (_, ctx) => {
    clearRetry();
    preparedLeaf = ctx.sessionManager.getLeafId();
    turnRoute = ctx.model && route(ctx.model);
  });
  pi.on('before_provider_request', ({ payload }, ctx) => {
    if (!ctx.model || ctx.signal?.aborted || branchChanged(ctx)) return;
    const saved = current(ctx);
    if (saved === false) {
      ctx.ui.notify(unavailable, 'error');
      return ctx.abort();
    }
    if (!saved || routeChanged(ctx)) return;
    const sent = restore(pi, payload, ctx.model, saved);
    if (sent === false) {
      ctx.ui.notify('Checkpoint position changed. Cannot send an incomplete request.', 'error');
      return ctx.abort();
    }
    inserted = sent;
  });

  pi.on('message_end', ({ message }, ctx) => {
    if (message.role !== 'assistant') return;
    if (billingStop(message)) {
      cancel();
      return ctx.abort(); // Do not let Pi start a recovery summary after a billing error.
    }
    if (inserted && rejected(message, inserted) && ctx.model && route(ctx.model) === turnRoute) {
      const { id } = inserted;
      const saved = current(ctx);
      if (!saved || saved.id !== id || branchChanged(ctx)) return;
      if (!readable(saved.summary)) {
        pi.appendEntry(rejectedType, { id });
        ctx.ui.notify('Provider rejected the encrypted checkpoint. No saved handoff. Resume before this compaction.', 'error');
        return ctx.abort();
      }
      // A boundary preview is expensive. Subscribe only for this failed request.
      offRetry = pi.on('agent_before_settle', (event, ctx) => {
        clearRetry();
        const last = event.context.contextEntries.findLast((e) => e.messages.length)?.sourceEntry;
        const saved = current(ctx);
        if (event.outcome !== 'error' || last?.type !== 'message' || last.message !== message ||
            !ctx.model || route(ctx.model) !== turnRoute || !saved || saved.id !== id) return;
        ctx.ui.notify('Provider rejected the checkpoint. Retrying once with text.', 'warning');
        return {
          entries: [...event.entries,
            { type: 'custom', customType: rejectedType, data: { id } },
            { type: 'context_edit', targetId: last.id, replacement: null },
          ],
          continue: true,
        };
      });
    }
  });

  pi.on('session_before_compact', async (event, ctx) => {
    const { preparation, signal, customInstructions, willRetry, reason } = event;
    // Pi checks the threshold before it allows the failed turn to settle.
    if (reason === 'threshold') {
      if (offRetry) return { cancel: true };
      const instructed = new Set<string>();
      pi.events.emit('bitter-pi:pending-text-cut', instructed);
      if (instructed.has(ctx.sessionManager.getSessionId())) return;
    }
    if (signal.aborted) return { cancel: true };
    function stop() {
      if (!signal.aborted) ctx.ui.notify(unavailable, 'error');
      // Cancelling just pre-prompt compaction lets the same prompt request a second handoff.
      if (reason !== 'manual') ctx.abort();
      return { cancel: true };
    }
    const model = nativeModel(ctx);
    const saved = current(ctx);
    const anchor = event.branchEntries.at(-1)?.id;
    if (!anchor || saved === false || !matches(saved, preparation.previousSummary)) return stop();

    const op = operation(ctx, signal);
    const valid = () => !op.signal.aborted && unchanged(ctx.sessionManager, anchor);
    // Pi's text summarizer reads preparation directly, not the context hook.
    async function prepareText() {
      if (!saved || preparation.previousSummary !== deferred) return;
      const summary = await portable(ctx, saved, op.signal);
      if (!summary || !valid()) return stop();
      preparation.previousSummary = summary;
    }
    try {
      if (!valid()) return stop();
      if (willRetry || customInstructions || !model) return await prepareText();
      if (saved && (saved.disabled || saved.native !== route(model))) {
        const failure = await prepareText();
        if (failure) return failure;
        if (!valid() || !ctx.model || route(ctx.model) !== route(model)) return { cancel: true };
      }
      const keep = preparation.settings.keepRecentTokens;
      const prefix = nativePrefix(pi, event.branchEntries, model, keep, preparation.previousSummary, hidden);
      if (!prefix) return await prepareText();
      const value = await compact(pi, ctx, model, prefix.messages, saved, keep, op.signal);
      if (!valid() || !ctx.model || route(ctx.model) !== route(model) || value?.cancel) return { cancel: true };
      if (!value || 'rejected' in value) {
        if (value?.rejected && saved) {
          pi.appendEntry(rejectedType, { id: saved.id });
          if (!readable(saved.summary)) return stop();
        }
        ctx.ui.notify('Native compaction unavailable; using Pi summary.', 'warning');
        return await prepareText();
      }
      return { compaction: { ...value, firstKeptEntryId: prefix.firstKeptEntryId, tokensBefore: preparation.tokensBefore } };
    } catch {
      // Pi logs thrown extension errors and otherwise proceeds with its default
      // summarizer, which must never see a placeholder or an unverified route.
      return stop();
    } finally {
      op.release();
    }
  });
}
