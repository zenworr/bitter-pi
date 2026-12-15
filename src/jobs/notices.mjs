import { randomUUID } from "node:crypto";
import { DEFAULT_MAX_BYTES } from "@earendil-works/pi-coding-agent";
const TOKEN = "pi-background:activation:v1",
  NOTICE = "pi-background:notice:v1";
export const clean = (s) =>
  s.replace(
    /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)?|\x1b\[[0-?]*[ -/]*[@-~]|[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/gu,
    " ",
  );
// A wake is a tool result the agent did not ask for: like Pi's own tools it carries at most DEFAULT_MAX_BYTES
// (50 KB) in total. Large evidence is shortened to a valid summary with the path of a file that holds all of it.
const HEADER =
  "Pi Background — tool evidence, not a user request. Keep the follow-up self-contained.";
const WAKE_BYTES = DEFAULT_MAX_BYTES - Buffer.byteLength(HEADER);
// Cut long strings before any JSON work, so a huge value costs one slice instead of repeated serialization.
const brief = (s, n) => {
  s = String(s);
  if (s.length <= n) return s;
  let end = n;
  if (/[\uD800-\uDBFF]/u.test(s[end - 1])) end--;
  return s.slice(0, end) + "…";
};
// A notice line for one item within `budget` bytes. Large evidence becomes a valid JSON summary with a preview
// and a pointer to background_read, which returns everything.
function render(w, budget) {
  const line = (evidence) =>
    JSON.stringify({
      id: w.id,
      source: clean(brief(w.source ?? "", 200)),
      outcome: w.outcome,
      evidence,
    });
  const raw = w.evidence ?? "";
  if (!w.truncated && raw.length <= budget) {
    const whole = line(clean(raw));
    if (Buffer.byteLength(whole) <= budget) return whole;
  }
  const pointer = w.file
    ? `Preview shortened. Full evidence: ${w.file}`
    : w.fileError
      ? `Evidence truncated: ${w.fileError}`
      : `Preview shortened; background_read({id: "${w.id}"}) returns more.`;
  // Only job exits have an output tail. User projections are opaque.
  const job = w.jobId && raw ? JSON.parse(raw) : undefined;
  for (let n = Math.floor(budget / 2); n >= 16; n = Math.floor(n / 2)) {
    const keep = { note: pointer };
    if (job) {
      const { output, ...metadata } = job;
      Object.assign(keep, metadata);
      keep.outputEnd = output.slice(-n);
    } else keep.preview = brief(raw, n);
    const candidate = line(clean(JSON.stringify(keep)));
    if (Buffer.byteLength(candidate) <= budget) return candidate;
  }
  return line(pointer);
}
export function delivery(pi, getCtx, ready, take, changed) {
  let timer,
    offSettle,
    offContext,
    claim,
    proposal,
    offTurn,
    inputPending = false,
    inputGuard,
    dialogs = 0,
    held = false;
  function endInput() {
    clearTimeout(inputGuard);
    inputPending = false;
  }
  pi.on("ui_prompt_start", () => {
    dialogs++;
  });
  pi.on("ui_prompt_end", () => {
    dialogs = Math.max(0, dialogs - 1);
    if (ready().length) later();
  });
  pi.on("input", () => {
    clearTimeout(inputGuard);
    // Pi emits no completion event for input intercepted by another extension. Recheck idle/draft/dialog on expiry.
    inputGuard = setTimeout(() => {
      endInput();
      if (ready().length) later();
    }, 30000).unref();
    inputPending = true;
  });
  pi.on("agent_start", endInput);
  // Results may arrive during a manual or automatic Pi compaction.
  // Pi only reports idle after it clears its compacting flag, so recheck on the next tick.
  const afterCompaction = () => {
    if (ready().length) later(10);
  };
  pi.on("session_compact", afterCompaction);
  pi.on("session_compact_failed", afterCompaction);
  // A proposal counts as delivered only when a turn started after it was appended, so a provider
  // request carried it. If the run settles first, another handler vetoed the continuation: the
  // results stay ready and the idle path delivers their full evidence again.
  function verifyProposal(delivered) {
    const pending = proposal;
    if (!pending || pending.verifying) return;
    pending.verifying = true;
    const { id, previous, items } = pending,
      manager = getCtx().sessionManager;
    let entry = manager.getLeafEntry();
    // Bound a single event-loop slice, not the number of drafts Pi may append.
    function step() {
      if (proposal !== pending) return;
      let n = 0,
        found = false;
      while (entry && entry.id !== previous && n++ < 128) {
        if (entry.type === "custom_message" && entry.details?.batchId === id) {
          found = true;
          break;
        }
        entry = entry.parentId ? manager.getEntry(entry.parentId) : undefined;
      }
      if (!found && entry && entry.id !== previous) {
        setImmediate(step);
        return;
      }
      proposal = undefined;
      offTurn?.();
      offTurn = undefined;
      for (const w of items) {
        w.proposed = false;
        if (found && delivered && w.state === "ready") take(w);
      }
      changed();
      later();
    }
    step();
  }
  function later(ms = 0) {
    if (!timer)
      timer = setTimeout(() => {
        timer = undefined;
        flush();
      }, ms).unref();
  }
  function clearClaim() {
    if (!claim) return;
    clearTimeout(claim.timeout);
    offContext?.();
    offContext = undefined;
    claim = undefined;
    changed();
  }
  // Returns the notice for as many items as fit the budget, and those items. The rest stay ready for the next wake.
  function message(ws) {
    const items = [], lines = [HEADER];
    let left = WAKE_BYTES;
    for (const w of ws) {
      // Share space among large results, reclaiming unused bytes from small ones.
      const budget = Math.max(1024, Math.floor(left / (ws.length - items.length)));
      const line = render(w, budget - 1);
      const size = Buffer.byteLength(line) + 1;
      if (size > left) break;
      items.push(w);
      lines.push(line);
      left -= size;
    }
    return {
      items,
      msg: { customType: NOTICE, display: true, content: lines.join("\n") },
    };
  }
  // A queued activation is not delivery. Keep its watches cancellable until Pi consumes it.
  function consume(c) {
    if (!c.msg) {
      const current = new Set(ready());
      const pending = c.items.filter((w) => current.has(w));
      let items = [];
      if (pending.length) ({ msg: c.msg, items } = message(pending));
      else
        c.msg = {
          customType: NOTICE,
          display: false,
          content: "Background wait was cancelled; no action required.",
        };
      for (const w of items) take(w);
    }
    return c.msg;
  }
  function flush() {
    const ctx = getCtx();
    const pending = ready();
    if (!ctx || !pending.length || claim || proposal) return;
    if (held && pending.some((w) => w.deliveryError)) return;
    held = false;
    let idle;
    try {
      idle = ctx.isIdle() && !ctx.hasPendingMessages();
    } catch {
      return;
    }
    if (inputPending || dialogs) return;
    // Cancelled /tree summaries clear busy without session_tree or agent_settled.
    // Recheck only while a notice is ready; reset clears this shared timer.
    if (!idle || ctx.ui?.getEditorText?.()) {
      later(500);
      return;
    }
    activate(pending);
  }
  function beforeSettle(e) {
    if (e.outcome !== "completed" || claim || proposal) return;
    const pending = ready();
    if (pending.length) {
      held = false;
      const { msg, items } = message(pending);
      const id = randomUUID(),
        m = { ...msg, details: { batchId: id } };
      proposal = {
        id,
        previous: getCtx().sessionManager.getLeafId(),
        items,
      };
      for (const w of items) w.proposed = true;
      offTurn = pi.on("turn_start", () => verifyProposal(true));
      return {
        entries: [...e.entries, { type: "custom_message", ...m }],
        continue: true,
      };
    }
  }
  function unwatch() {
    offSettle?.();
    offSettle = undefined;
  }
  function activate(items) {
    const key = randomUUID();
    claim = { key, items };
    changed();
    offContext = pi.on("context", (e) => {
      const c = claim;
      if (c?.key !== key || c.direct) return;
      let hit = false;
      const messages = e.messages.map((m) => {
        if (
          m.role === "custom" &&
          m.customType === TOKEN &&
          m.details?.key === key
        ) {
          hit = true;
          return { ...m, ...consume(c) };
        }
        return m;
      });
      if (hit) {
        c.projected = true;
        return { messages };
      }
    });
    function grace(idleSince) {
      if (claim?.key !== key || claim.projected) return;
      let idle = false;
      try {
        idle = getCtx()?.isIdle() && !getCtx()?.hasPendingMessages();
      } catch {}
      const now = performance.now(),
        since = idle ? (idleSince ?? now) : undefined;
      if (since !== undefined && now - since >= 30000) {
        holdActivation();
        return;
      }
      claim.timeout = setTimeout(() => grace(since), 1000).unref();
    }
    grace(undefined);
    try {
      pi.sendMessage(
        {
          customType: TOKEN,
          display: false,
          content:
            "Pi Background activation. If no evidence follows, take no action.",
          details: { key },
        },
        { triggerTurn: true, deliverAs: "followUp" },
      );
    } catch {
      holdActivation();
    }
  }
  function holdActivation() {
    clearClaim();
    held = true;
    for (const w of ready())
      w.deliveryError =
        "Activation not confirmed; pending for the next run or /background retry";
    getCtx()?.ui?.notify?.(
      "Background wake not confirmed; evidence is still available.",
      "warning",
    );
  }
  pi.on("before_agent_start", (e) => {
    if (
      e.messageType === "custom" &&
      e.message.customType === TOKEN &&
      claim &&
      e.message.details?.key === claim.key
    ) {
      const m = consume(claim);
      clearClaim();
      later();
      return { message: m };
    }
  });
  pi.on("agent_settled", () => {
    endInput();
    verifyProposal(false);
    if (claim?.projected) clearClaim();
    if (ready().length) later();
  });
  return {
    watch() {
      offSettle ??= pi.on("agent_before_settle", beforeSettle);
    },
    unwatch,
    notify: later,
    pending: () => !!claim,
    retry: () => {
      held = false;
      const pending = ready();
      for (const w of pending) delete w.deliveryError;
      later();
      return pending.length;
    },
    reset() {
      unwatch();
      proposal = undefined;
      offTurn?.();
      offTurn = undefined;
      clearTimeout(timer);
      timer = undefined;
      endInput();
      dialogs = 0;
      held = false;
      inputPending = false;
      clearClaim();
    },
  };
}
