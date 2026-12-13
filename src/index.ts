import { registerSessionResourceCleanup, type Api, type Model } from '@earendil-works/pi-ai';
import {
  buildSessionProjection,
  calculateContextTokens,
  convertToLlm,
  estimateTokens,
  SettingsManager,
  type ExtensionAPI,
  type ExtensionContext,
  type SessionEntry,
} from '@earendil-works/pi-coding-agent';
import { billingStop, checkpoint, compact, nativeModel, restore, route } from './native.ts';
import { ancestors, recall } from './recall.ts';

type Replay = { leaf: string | null; saved: ReturnType<typeof checkpoint> };

// Resolve from the actual branch, even before a tree event reaches us. A later
// context edit invalidates detached replay (including Codex's saved user text).
function lookup(path: Iterable<SessionEntry>, cache?: Replay) {
  for (const e of path) {
    if (e.id === cache?.leaf) return cache.saved;
    if (e.type === 'context_edit') return null;
    if (e.type === 'compaction') return checkpoint(e);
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
  pi.on('session_start', reset);
  pi.on('session_tree', reset);
  pi.on('session_compact', reset);
  pi.on('session_shutdown', cancel);
  pi.on('model_select', cancel);
  pi.on('before_provider_request', ({ payload }, ctx) => {
    const leaf = ctx.sessionManager.getLeafId();
    if (active?.leaf !== leaf) active = { leaf, saved: lookup(ancestors(ctx.sessionManager), active) };
    if (active.saved && ctx.model) restore(payload, ctx.model, active.saved);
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

  pi.on('session_before_compact', async ({ preparation, signal, customInstructions, willRetry }, ctx) => {
    if (signal.aborted) {
      cancel();
      return { cancel: true };
    }
    // Pi can move the cut past oversized input omitted from a failed attempt.
    const model = nativeModel(ctx);
    if (willRetry || customInstructions || !model) return cancel();
    if (job && (job.route !== route(model) || !unchanged(ctx.sessionManager, job.anchor))) cancel();
    job ??= start(pi, ctx, model, preparation.settings.keepRecentTokens);
    if (!job) return;
    const current = job;
    const abort = () => current.controller.abort();
    signal.addEventListener('abort', abort, { once: true });
    try {
      const value = await current.result;
      if (current !== job || signal.aborted || value?.cancel || !unchanged(ctx.sessionManager, current.anchor))
        return { cancel: true };
      if (!value) return ctx.ui.notify('Native compaction unavailable; using Pi summary.', 'warning');
      const { firstKeptEntryId } = current;
      return { compaction: { ...value, firstKeptEntryId, tokensBefore: preparation.tokensBefore } };
    } finally {
      signal.removeEventListener('abort', abort);
      if (current === job) job = undefined;
    }
  });
}
