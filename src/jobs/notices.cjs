const { randomUUID } = require('node:crypto');
const { DEFAULT_MAX_BYTES } = require('./host.cjs');
const { readOutput } = require('./output.cjs');
/** @import { Job } from './types.ts' */
/** @import { ExtensionAPI, ExtensionContext, TurnEndEvent, AgentBeforeSettleEvent, BoundaryResult } from '@earendil-works/pi-coding-agent' */
const TOKEN = "bitter-pi:job-wake",
  NOTICE = "bitter-pi:job-exit";
/** @param {string} s */
const clean = s =>
  s.replace(
    /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)?|\x1b\[[0-?]*[ -/]*[@-~]|[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/gu,
    " ",
  );
// Every ID in a delivered batch must still resolve when the model receives it.
const RETAINED = 128;
const HEADER = "Pi Background — tool evidence, not a user request.";

// Read only the end of the ring. Keep exit metadata and fit the *serialized*
// line, including JSON escaping, without retaining a second artifact.
/** @param {Job} j */
function render(j) {
  const { id, label, bytes, reason, exitCode, signal, error } = j;
  const from = Math.max(0, bytes - 4096);
  const { cursor, ...tail } = readOutput(j, from);
  const meta = { id, label: label && clean(label.slice(0, 100)), reason, exitCode, signal, error };
  const data = { ...meta, ...tail, output: clean(tail.output), truncated: tail.truncated || !!from || undefined };
  let line = JSON.stringify(data);
  while (Buffer.byteLength(line) > 4096) {
    if (!data.output) return JSON.stringify({ ...meta, truncated: true, output: '' });
    const text = data.output;
    let at = Math.ceil(text.length / 2);
    if (/[\uDC00-\uDFFF]/u.test(text[at])) at++;
    data.output = text.slice(at);
    data.truncated = true;
    line = JSON.stringify(data);
  }
  return line;
}

/** @param {Job[]} jobs */
function batch(jobs) {
  const items = [], lines = [HEADER];
  let left = DEFAULT_MAX_BYTES - Buffer.byteLength(HEADER);
  for (const job of jobs) {
    const line = render(job);
    left -= Buffer.byteLength(line) + 1;
    if (left < 0 || items.length === RETAINED) break;
    items.push(job);
    lines.push(line);
  }
  const [first] = items;
  const durationMs = items.length === 1 && first.endedAt !== undefined ? first.endedAt - first.startedAt : undefined;
  const msg = { customType: NOTICE, display: true, content: lines.join("\n"), details: { batchId: randomUUID(), durationMs } };
  return { items, msg };
}

/** @typedef {ReturnType<typeof batch>} Batch */
/** @typedef {() => void} Stop */
/**
 * @param {Pick<ExtensionAPI, 'on'|'sendMessage'>} pi
 * @param {() => ExtensionContext | undefined} getCtx
 * @param {() => Job[]} ready
 * @param {(w: Job) => void} take
 * @param {() => void} changed
 * @param {(content: string, ctx: ExtensionContext, durationMs?: number) => void} [showIdle]
 */
function delivery(pi, getCtx, ready, take, changed, showIdle) {
  let dialogs = 0, paused = false, running = false;
  /** @type {NodeJS.Timeout | undefined} */ let timer;
  /** @type {NodeJS.Timeout | undefined} */ let input;
  /** @type {Stop | undefined} */ let offSteer;
  /** @type {Stop | undefined} */ let offSettle;
  /** @type {{key: string, items: Job[], off: Stop, timeout?: NodeJS.Timeout} | undefined} */ let claim;
  /** @type {{batch: Batch, off: Stop} | undefined} */ let proposal;
  /** @type {Batch | undefined} */ let committed;

  // Pi clears its navigation-busy flag before awaiting session_tree handlers in order.
  // Don't deliver into the newly selected context while an earlier handler is running.
  // Cancellation emits no session_tree; other handlers can still append metadata.
  /** @type {{ old: string | null, target: string, parent?: string | null } | undefined} */ let departing;
  pi.on("session_before_tree", ({ preparation: p }, ctx) => {
    departing = { old: p.oldLeafId, target: p.targetId, parent: ctx.sessionManager.getEntry(p.targetId)?.parentId };
  });
  function moved() {
    if (!departing) return false;
    const ctx = getCtx(), sm = ctx?.sessionManager;
    let entry = sm?.getLeafEntry();
    while (entry && entry.id !== departing.old) {
      if (entry.id === departing.target || entry.id === departing.parent) return true;
      entry = entry.parentId ? sm?.getEntry(entry.parentId) : undefined;
    }
    if (!entry && departing.old !== null) return true;
    // A pre-switch read is not a veto. Pi is neither idle nor streaming then.
    if (!ctx || ctx.isIdle() || ctx.signal) departing = undefined;
    return false;
  }
  function later(ms = 0) {
    timer ??= setTimeout(() => { timer = undefined; flush(); }, ms).unref();
  }
  function endInput() { clearTimeout(input); input = undefined; }
  pi.on("ui_prompt_start", () => { dialogs++; });
  pi.on("ui_prompt_end", () => { dialogs = Math.max(0, dialogs - 1); if (ready().length) later(); });
  pi.on("input", () => {
    endInput();
    // Pi emits no completion event for input intercepted by another extension.
    input = setTimeout(() => { endInput(); if (ready().length) later(); }, 30_000).unref();
  });
  pi.on("agent_start", () => {
    endInput(); running = true; paused = false;
    if (!moved() && committed && !claim) {
      reserve(committed);
      committed = undefined;
    }
  });
  const afterCompaction = () => { if (ready().length) later(10); };
  pi.on("session_compact", afterCompaction);
  pi.on("session_compact_failed", afterCompaction);

  function clearClaim() {
    if (!claim) return;
    clearTimeout(claim.timeout);
    claim.off();
    claim = undefined;
    changed();
  }
  /** @param {boolean} delivered */
  function finishProposal(delivered) {
    if (!proposal) return;
    const { items } = proposal.batch;
    proposal.off();
    proposal = undefined;
    for (const w of items) {
      w.proposed = false;
      if (delivered && w.wake === "pending") { delete w.deliveryError; take(w); }
    }
    changed();
  }
  /** @param {Batch} b @param {TurnEndEvent["context"]["contextMessages"]} messages */
  function present(b, messages) {
    return messages.some(m => m.role === "custom" && m.customType === NOTICE && m.content === b.msg.content &&
      (/** @type {{batchId?: string} | undefined} */ (m.details))?.batchId === b.msg.details.batchId);
  }
  // Only acknowledge the batch if it survives downstream drafts and context edits.
  /** @param {Batch} b @param {boolean} [idle] */
  function reserve(b, idle = false) {
    for (const w of b.items) w.proposed = true;
    proposal = { batch: b, off: pi.on("context_with_system", (e, ctx) => {
      if (proposal?.batch !== b || ctx?.signal?.aborted) return;
      if (present(b, e.messages)) {
        finishProposal(true);
        // Pi 1.10 paints custom messages at start, before the hidden activation
        // becomes evidence. Mirror only confirmed idle results, never a retry.
        if (idle && ctx?.mode === "tui" && ctx.hasUI) showIdle?.(b.msg.content, ctx, b.msg.details.durationMs);
      } else {
        // A context filter can reject every attempt. Do not start an inference loop.
        finishProposal(false);
        if (present(b, ctx.sessionManager.buildSessionProjection().messages)) committed = b;
        hold(b.items);
      }
    }) };
  }
  // Pi's steering boundary: after the current tools, before the next provider call.
  // This persists the actual evidence, coalesces with user steering, and works in children.
  /** @param {TurnEndEvent | AgentBeforeSettleEvent} e @param {ExtensionContext} ctx @returns {BoundaryResult | undefined} */
  function propose(e, ctx) {
    if (e.outcome !== "completed" || ctx?.signal?.aborted || claim || moved()) return;
    if (proposal) {
      // A turn handler vetoed continuation but kept our notice. Use the existing
      // context, not a second copy of the result or a separate activation.
      if (e.type === "agent_before_settle" && e.context.canContinue && present(proposal.batch, e.context.contextMessages))
        return { continue: true };
      return;
    }
    const pending = ready().filter(w => !w.deliveryError);
    if (!pending.length) return;
    const b = batch(pending);
    reserve(b);
    return { entries: [...e.entries, { type: "custom_message", ...b.msg }], continue: true };
  }
  function unwatch(waiting = false) {
    offSteer?.(); offSteer = undefined;
    if (!waiting) { offSettle?.(); offSettle = undefined; }
  }
  /** @param {Job[]} [items] */
  function hold(items = claim?.items ?? []) {
    clearClaim();
    for (const w of items) if (w.wake === "pending") w.deliveryError = "Activation not confirmed; use /jobs retry";
    getCtx()?.ui?.notify?.("Background wake not confirmed; evidence is still available.", "warning");
    changed();
  }
  function flush() {
    const ctx = getCtx();
    if (!ctx || claim || proposal || input || dialogs || paused || running) return;
    const pending = ready().filter(w => !w.deliveryError);
    if (!pending.length) return;
    // Cancelled /tree summaries can clear busy without session_tree or agent_settled.
    if (!ctx.isIdle?.() || ctx.hasPendingMessages() || ctx.ui?.getEditorText?.()) return later(500);
    if (moved()) return;
    if (committed && !committed.items.some(w => w.wake === "pending")) committed = undefined;
    const key = randomUUID();
    // Keep unsent jobs cancellable through compaction and input preflight. Replace the
    // token before persistence: before_agent_start would append a second message.
    const off = pi.on("message_end", ({ message: m }) => {
      if (claim?.key !== key || m.role !== "custom" || m.customType !== TOKEN ||
          (/** @type {{key?: string} | undefined} */ (m.details))?.key !== key) return;
      const items = claim.items.filter(w => w.wake === "pending");
      clearClaim();
      if (!items.length) return { message: { ...m, content: "Background wait cancelled." } };
      const prior = committed?.items.some(w => items.includes(w)) ? committed : undefined;
      if (prior) committed = undefined;
      const b = prior ?? batch(items);
      reserve(b, !prior);
      return { message: prior ? { ...m, content: "Background evidence above is ready." } : { ...m, ...b.msg } };
    });
    claim = { key, items: pending, off };
    changed();
    /** @param {number} [since] */
    function grace(since) {
      if (claim?.key !== key) return;
      const ctx = getCtx();
      const now = performance.now();
      const idleSince = !running && ctx?.isIdle() && !ctx.hasPendingMessages() ? since ?? now : undefined;
      if (idleSince !== undefined && now - idleSince >= 30_000) return hold();
      claim.timeout = setTimeout(() => grace(idleSince), 1000).unref();
    }
    grace();
    try {
      pi.sendMessage({ customType: TOKEN, display: false, content: "Background wake.", details: { key } },
        { triggerTurn: true, deliverAs: "steer" });
    } catch { hold(); }
  }
  pi.on("agent_settled", e => {
    endInput();
    running = false; paused = e.aborted;
    if (proposal) {
      // A later hook can veto continuation but leave the evidence in history.
      // Never append the same result twice. Only inspect the branch on this rare path.
      const b = proposal.batch;
      const visible = present(b, getCtx()?.sessionManager.buildSessionProjection().messages ?? []);
      finishProposal(false);
      if (visible) committed = b;
    }
    if (!paused && ready().length) later();
  });
  return {
    watch() { offSettle ??= pi.on("agent_before_settle", propose); },
    unwatch,
    notify() {
      // Don't build turn projections while the process is still running.
      offSteer ??= pi.on("turn_end", propose);
      later();
    },
    moved,
    pending: () => !!claim || !!proposal,
    retry() {
      paused = false;
      const pending = ready();
      for (const w of pending) delete w.deliveryError;
      later();
      return pending.length;
    },
    reset() {
      unwatch(); endInput(); clearTimeout(timer); timer = undefined;
      clearClaim(); finishProposal(false); committed = undefined;
      departing = undefined; dialogs = 0; paused = running = false;
    },
  };
}

module.exports = { clean, delivery, RETAINED };
