import { registerSessionResourceCleanup, type Api, type Model } from '@earendil-works/pi-ai';
import {
  buildSessionProjection,
  calculateContextTokens,
  convertToLlm,
  estimateTokens,
  parseArgs,
  SettingsManager,
  type CompactionEntry,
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
  restore,
  route,
} from './native.ts';
import { ancestors, recall } from './recall.ts';

type Checkpoint = NonNullable<ReturnType<typeof checkpoint>>;
type Replay = { leaf: string | null; saved: Checkpoint | null };
const handoffType = 'native-compaction:handoff';

// Walk back to the newest cut. Edits to the visible tail (including Pi hiding a
// failed attempt) are safe. An edit still unresolved at the boundary is not.
function lookup(path: Iterable<SessionEntry>, cache?: Replay) {
  const edited = new Set<string>();
  let cut: CompactionEntry | undefined;
  let cached: { id: string; summary: string } | undefined;
  for (const e of path) {
    if (!cut) {
      if (e.id === cache?.leaf && !cached && !edited.size) return cache.saved;
      if (e.type === 'context_edit') edited.add(e.targetId);
      if (e.type === 'custom' && e.customType === handoffType) cached ??= e.data as typeof cached;
      if (e.type === 'compaction') cut = e;
    }
    if (edited.size) edited.delete(e.id);
    // Once we enter the retained range, require its boundary to exist on this branch.
    if (cut && ((e === cut && !edited.size) || e.id === cut.firstKeptEntryId)) {
      if (edited.size) return null;
      const saved = checkpoint(cut);
      if (saved && cached?.id === cut.id) saved.summary = cached.summary;
      return saved;
    }
  }
  return null;
}

// Only inspect new entries. Ordinary turns can follow the snapshot, but edits,
// another cut, system changes or leaving the branch invalidate its prefix.
function unchanged(sm: ExtensionContext['sessionManager'], anchor: string) {
  for (const e of ancestors(sm)) {
    if (e.id === anchor) return true;
    if (
      e.type === 'compaction' ||
      e.type === 'context_edit' ||
      (e.type === 'message' && e.message.role === 'system')
    )
      return false;
  }
  return false;
}

function start(pi: ExtensionAPI, ctx: ExtensionContext, model: Model<Api>, keep: number) {
  const sm = ctx.sessionManager;
  // Let Pi project edits and message types, but don't index months of archived entries.
  const path = [];
  let boundary: string | undefined;
  for (const e of ancestors(sm)) {
    path.push(e);
    if (e.type === 'compaction') boundary ??= e.firstKeptEntryId;
    if (e.id === boundary) break;
  }
  const previous = lookup(path);
  const { entries } = buildSessionProjection(path.reverse());
  // Direct compaction requests bypass Pi's context hook. Never compact a placeholder.
  const summary = entries[0]?.messages.find((m) => m.role === 'compactionSummary');
  if (summary?.summary === deferred && previous && previous.native !== route(model)) {
    if (previous.summary === deferred) return;
    summary.summary = previous.summary;
  }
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

  const anchor = path.at(-1)!.id;
  const sessionId = sm.getSessionId();
  const controller = new AbortController();
  const release = registerSessionResourceCleanup((id) => {
    if (!id || id === sessionId) controller.abort();
  });
  const result = compact(pi, ctx, model, convertToLlm(prefix), previous, keep, controller.signal)
    .catch(() => undefined)
    .finally(release);
  return { controller, result, firstKeptEntryId: entries[cut].sourceEntry.id, route: route(model), anchor };
}

// Pi restores the branch's last tool selection, including stale removals.
function restoreRecall(pi: ExtensionAPI, ctx: ExtensionContext) {
  const active = pi.getActiveTools();
  if (active.includes('recall') || !pi.getAllTools().some((t) => t.name === 'recall')) return;
  if (
    pi.getSettings().defaultTools?.includes('-recall') ||
    parseArgs(process.argv.slice(2)).tools?.includes('-recall')
  )
    return;
  for (const e of ancestors(ctx.sessionManager)) {
    if (e.type !== 'message' || e.message.role !== 'system') continue;
    // Pi processes additions last when the same message replaces a tool.
    if (e.message.toolsAdded?.some((t) => t.name === 'recall')) return;
    if (e.message.toolsRemoved?.some((t) => t.name === 'recall')) {
      pi.setActiveTools([...active, 'recall']);
      return;
    }
  }
}

export default function nativeCompaction(pi: ExtensionAPI) {
  pi.registerTool(recall);
  let active: Replay | undefined;
  let job: ReturnType<typeof start>;

  function cancel() {
    job?.controller.abort();
    job = undefined;
  }
  function reset() {
    cancel();
    active = undefined;
  }
  function resume(_: unknown, ctx: ExtensionContext) {
    reset();
    restoreRecall(pi, ctx);
  }
  pi.on('session_start', resume);
  pi.on('session_tree', resume);
  pi.on('session_compact', reset);
  pi.on('session_shutdown', cancel);
  pi.on('model_select', cancel);

  function current(ctx: ExtensionContext) {
    const leaf = ctx.sessionManager.getLeafId();
    if (active?.leaf !== leaf) active = { leaf, saved: lookup(ancestors(ctx.sessionManager), active) };
    return active.saved;
  }

  // Share work only between readers of the same branch snapshot.
  const pending = new WeakMap<Checkpoint, { signal?: AbortSignal; task: Promise<string | undefined> }>();
  async function portable(ctx: ExtensionContext, saved: Checkpoint, signal?: AbortSignal) {
    if (signal?.aborted) return;
    if (saved.summary !== deferred) return saved.summary;
    const existing = pending.get(saved);
    if (existing && !existing.signal?.aborted) return existing.task;
    // Escape can be followed by a resubmission before the cancelled transport settles.
    const { ui } = ctx;
    ui.setWorkingMessage('Summarizing native checkpoint…');
    const task = generate(ctx, saved, signal).finally(() => {
      if (pending.get(saved)?.task !== task) return;
      pending.delete(saved);
      ui.setWorkingMessage();
    });
    pending.set(saved, { signal, task });
    return task;
  }
  async function generate(ctx: ExtensionContext, saved: Checkpoint, signal?: AbortSignal) {
    try {
      const summary = await handoff(pi, ctx, saved, signal);
      if (signal?.aborted || current(ctx) !== saved) return;
      pi.appendEntry(handoffType, { id: saved.id, summary });
      active = undefined;
      return summary;
    } catch {
      if (!signal?.aborted)
        ctx.ui.notify('Could not read the native checkpoint. Check the original model and retry.', 'error');
    }
  }

  pi.on('context_with_system', async ({ messages }, ctx) => {
    const saved = current(ctx);
    if (!saved || !ctx.model) return;
    const message = messages.find((m) => m.role === 'compactionSummary');
    if (!message) return;
    if (message.summary === deferred && saved.native !== route(ctx.model)) {
      const summary = await portable(ctx, saved, ctx.signal);
      if (!summary) return ctx.abort();
      message.summary = summary;
    }
    // Keep a single note at the cut. A disappearing suffix breaks WebSocket prefix reuse.
    if (pi.getActiveTools().includes('recall')) {
      messages.splice(messages.indexOf(message) + 1, 0, {
        role: 'custom',
        customType: 'native-compaction:resume',
        display: false,
        content:
          'Context was compacted. Check the latest user request and what already finished. Use recall for missing or conflicting details before repeating work or asking the user again.',
        timestamp: message.timestamp,
      });
    }
  });
  // Pi 1.10 exposes the live selection, not the physical target, on ordinary requests.
  let turnRoute: string | undefined;
  pi.on('turn_start', (_, ctx) => {
    turnRoute = ctx.model && route(ctx.model);
  });
  pi.on('before_provider_request', ({ payload }, ctx) => {
    const saved = current(ctx);
    if (!saved || !ctx.model || ctx.signal?.aborted) return;
    if (turnRoute !== route(ctx.model)) {
      ctx.ui.notify('Model changed during request preparation. Retry on the selected model.', 'warning');
      return ctx.abort();
    }
    restore(payload, ctx.model, saved);
  });

  // Prefetch one reserve ahead. Only Pi decides when to install the result.
  pi.on('message_end', ({ message }, ctx) => {
    if (message.role !== 'assistant') return;
    if (billingStop(message)) {
      cancel();
      return ctx.abort(); // Do not let Pi start a recovery summary after a billing error.
    }
    if (job || !['stop', 'toolUse'].includes(message.stopReason)) return;
    const model = nativeModel(ctx);
    if (!model) return;
    const { compaction } = pi.getSettings();
    const settings = SettingsManager.inMemory({ compaction }).getCompactionSettings(model);
    const threshold = model.contextWindow - 2 * settings.reserveTokens;
    if (settings.enabled && calculateContextTokens(message.usage) >= threshold)
      job = start(pi, ctx, model, settings.keepRecentTokens);
  });

  pi.on('session_before_compact', async (event, ctx) => {
    const { preparation, signal, customInstructions, willRetry, reason } = event;
    if (signal.aborted) {
      cancel();
      return { cancel: true };
    }
    const model = nativeModel(ctx);
    const saved = preparation.previousSummary === deferred ? current(ctx) : null;
    async function prepareText() {
      if (!saved || preparation.previousSummary !== deferred) return;
      const summary = await portable(ctx, saved, signal);
      if (!summary) {
        // Cancelling just pre-prompt compaction lets the same prompt request a second handoff.
        if (reason !== 'manual') ctx.abort();
        return { cancel: true };
      }
      preparation.previousSummary = summary;
    }
    // Pi's text summarizer reads preparation directly, not the context hook.
    if (willRetry || customInstructions || !model) {
      cancel();
      return prepareText();
    }
    if (job && (job.route !== route(model) || !unchanged(ctx.sessionManager, job.anchor))) cancel();
    if (saved && saved.native !== route(model)) {
      const failure = await prepareText();
      if (failure) return failure;
      if (!ctx.model || route(ctx.model) !== route(model)) return { cancel: true };
    }
    job ??= start(pi, ctx, model, preparation.settings.keepRecentTokens);
    if (!job) return prepareText();
    const running = job;
    const abort = () => running.controller.abort();
    signal.addEventListener('abort', abort, { once: true });
    try {
      const value = await running.result;
      if (
        running !== job ||
        signal.aborted ||
        value?.cancel ||
        !unchanged(ctx.sessionManager, running.anchor)
      )
        return { cancel: true };
      if (!value) {
        ctx.ui.notify('Native compaction unavailable; using Pi summary.', 'warning');
        return prepareText();
      }
      const { firstKeptEntryId } = running;
      return { compaction: { ...value, firstKeptEntryId, tokensBefore: preparation.tokensBefore } };
    } finally {
      signal.removeEventListener('abort', abort);
      if (running === job) job = undefined;
    }
  });
}
