/**
 * completion-outbox.ts — When background completions reach the parent.
 *
 * Claude Code queues each completion and, after every tool batch, hands the
 * model everything that queued up in one go: a busy parent sees what finished
 * during the batch before its next model call, and nothing waits for a sibling.
 * pi's steering queue would split those into one model call each under its
 * default `one-at-a-time` mode, so the outbox holds them and sends ONE message
 * at the boundary instead.
 *
 * - Parent busy: held until `turn_end`, which pi emits after the tool batch and
 *   before it reads the steering queue.
 * - Parent idle: sent after a short hold, so near-simultaneous completions
 *   share a turn and `get_subagent_result` still gets a moment to consume one.
 * - Parent turn aborted (Esc) or failed: held through it — pi clears its own
 *   queues on Esc — and sent once the run has ended, starting a turn. Claude
 *   Code keeps an agent's completion queued through Esc the same way and runs
 *   it as soon as the interrupted turn stops.
 * - Headless parent (print/JSON mode): nothing comes after the run settles, so
 *   the parent's `agent_before_settle` waits for background work, `take`s what
 *   is pending and returns it as an entry that continues the run.
 */

import type { Anchor, CompletionRun } from "./completion-branches.ts";
import type { NotificationDetails } from "./types.ts";

/** How long an idle parent's notification is held before it is sent. */
export const NOTIFICATION_HOLD_MS = 200;

export interface OutboxMessage {
  content: string;
  details: NotificationDetails;
}

/**
 * A notification for one or more agents, built when they finished: a resume
 * before the send must not rewrite it. Reading an agent's result cancels its
 * id, and an item left with none is dropped; `build` gets the ids still pending.
 */
export interface OutboxItem {
  ids: string[];
  runs?: CompletionRun[];
  anchor?(id: string): Anchor;
  build(ids: readonly string[]): OutboxMessage;
}

export class CompletionOutbox {
  private items: OutboxItem[] = [];
  private timer: ReturnType<typeof setTimeout> | undefined;
  private disposed = false;

  constructor(
    /** Delivers one message as a steer that triggers a turn when the parent is idle. */
    private send: (message: OutboxMessage) => void,
    /** Whether the parent has a run in flight, so a `turn_end` is coming. */
    private parentRunning: () => boolean,
    private active: (anchor: Anchor) => boolean = () => true,
    private canWake: () => boolean = () => true,
  ) {}

  /** A newer completion replaces its pending one only at the same dispatch point. */
  add(item: OutboxItem): void {
    // Work stopped at session_shutdown settles after dispose; sending its
    // notice would start a turn on the session being torn down.
    if (this.disposed) return;
    for (const id of item.ids) this.cancel(id, item.anchor?.(id) ?? null);
    this.items.push(item);
    if (!this.parentRunning()) this.arm();
  }

  /** The parent finished a turn: its tool batch is done, the next model call is not. */
  onTurnEnd(stopReason: string | undefined): void {
    // An aborted turn ends its run; a failed one may be retried. Either way
    // what is held waits for the next boundary or the run's end — sent now,
    // it would sit in a queue pi is about to clear.
    if (stopReason !== "aborted" && stopReason !== "error") this.flush();
  }

  /** Maintenance must preserve parked items, even after their agents are evicted. */
  hasPending(): boolean {
    return this.items.length > 0;
  }

  /** Only unread members: a group can have been partially delivered or consumed. */
  pendingRuns(id: string): CompletionRun[] {
    return this.items.flatMap(item => item.ids.includes(id) ? item.runs?.filter(run => run.id === id) ?? [] : []);
  }

  /** Whether a notification naming `id` is waiting to be sent. */
  has(id: string): boolean {
    return this.items.some(item => item.ids.includes(id) && this.active(item.anchor?.(id) ?? null));
  }

  /** The agent's result was read: it must not also be notified. */
  cancel(id: string, anchor?: Anchor): void {
    for (const item of this.items) {
      if (!item.ids.includes(id)) continue;
      const origin = item.anchor?.(id) ?? null;
      if (anchor === undefined ? this.active(origin) : origin === anchor) item.ids = item.ids.filter(i => i !== id);
    }
    this.items = this.items.filter(item => item.ids.length > 0);
  }

  /**
   * Completions that landed after the run's last `turn_end` would otherwise wait for the next run.
   * Called at `agent_end` and again at `agent_settled`: one can land while the ending run is still open.
   */
  onAgentEnd(): void {
    if (this.items.length > 0) this.arm();
  }

  dispose(): void {
    this.disposed = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    this.items = [];
  }

  /** Not reset by later items: the first completion is never pushed back. */
  private arm(): void {
    this.timer ??= setTimeout(() => {
      this.timer = undefined;
      // During /tree summarization the old leaf is still current, but Pi can
      // switch it under a new run. A veto or cancellation emits no session_tree.
      if (this.items.length && !this.parentRunning() && !this.canWake()) this.arm();
      else this.flush();
    }, NOTIFICATION_HOLD_MS);
  }

  /**
   * Everything pending as one message, removed from the outbox without being
   * sent — for a caller that delivers it itself, such as a headless parent's
   * `agent_before_settle` boundary returning it as an entry.
   */
  take(): OutboxMessage | undefined {
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    if (!this.items.length) return undefined;
    // Share ancestry walks only within this synchronous take. A later take
    // can see a different leaf even without a session_tree event.
    const active = new Map<Anchor, boolean>();
    const messages: OutboxMessage[] = [];
    for (const item of this.items) {
      const ids = item.ids.filter(id => {
        const anchor = item.anchor?.(id) ?? null;
        if (!active.has(anchor)) active.set(anchor, this.active(anchor));
        return active.get(anchor);
      });
      if (!ids.length) continue;
      messages.push(item.build(ids));
      item.ids = item.ids.filter(id => !ids.includes(id));
    }
    this.items = this.items.filter(item => item.ids.length > 0);
    return messages.length > 0 ? combine(messages) : undefined;
  }

  private flush(): void {
    const message = this.take();
    if (!message) return;
    // A send from a timer can outlive the session it was meant for (pi -p
    // tearing down): pi throws on the stale context, and nothing is left to tell.
    try { this.send(message); } catch { /* stale context */ }
  }
}

/** One message stays as it was built; several become one message with every agent's details. */
function combine(messages: OutboxMessage[]): OutboxMessage {
  if (messages.length === 1) return messages[0];
  const [first, ...rest] = messages.flatMap(({ details: { others, ...own } }) => [own, ...(others ?? [])]);
  return {
    content: `${messages.length} background tasks finished.\n\n${messages.map(m => m.content).join("\n\n")}`,
    details: { ...first, others: rest },
  };
}
