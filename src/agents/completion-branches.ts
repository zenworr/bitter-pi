import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { AgentRecordEntryData } from "./agent-record-entry.ts";
import type { AgentRecord } from "./types.ts";

/** A dispatch belongs to the branch containing its parent entry, not to whichever
 * branch happens to be visible when it settles. A root dispatch is shared. */
export type Anchor = string | null;

export interface CompletionRun {
  /** Same snapshot as the branch entry, never the live session. */
  saved?: AgentRecordEntryData;
  anchor: Anchor;
  key: string;
  id: string;
  consumed?: boolean;
}

export class CompletionBranches {
  private readonly runs = new WeakMap<AgentRecord, CompletionRun>();
  private readonly mentions = new WeakMap<ExtensionContext, Anchor>();
  private deferred: { anchor: Anchor; append: () => void }[] = [];
  private sequence = 0;

  constructor(private context: () => ExtensionContext | undefined) {}

  anchor(ctx = this.context()): Anchor {
    if (ctx && this.mentions.has(ctx)) return this.mentions.get(ctx)!;
    return ctx?.sessionManager?.getLeafId?.() ?? null;
  }

  /** A mention's off-screen model can take a turn before it invokes Agent. */
  mentionContext(ctx: ExtensionContext): ExtensionContext {
    const clone: ExtensionContext = Object.create(ctx);
    this.mentions.set(clone, this.anchor(ctx));
    return clone;
  }

  active(anchor: Anchor): boolean {
    if (anchor === null) return true;
    const manager = this.context()?.sessionManager;
    if (!manager) return false;
    // Walk only as far back as the dispatch, not the whole session on each
    // completion. Check the actual leaf even inside another session_tree hook.
    let id = manager.getLeafId();
    while (id !== null) {
      if (id === anchor) return true;
      id = manager.getEntry(id)?.parentId ?? null;
    }
    return false;
  }

  start(record: AgentRecord, anchor: Anchor): void {
    this.runs.set(record, { anchor, key: String(++this.sequence), id: record.id });
  }

  run(record: AgentRecord): CompletionRun {
    if (!this.runs.has(record)) this.start(record, this.anchor());
    return this.runs.get(record)!;
  }

  /** A long turn can outlive the live record or a resume can overwrite it. */
  snapshot(record: AgentRecord): AgentRecord {
    const copy = { ...record };
    this.runs.set(copy, this.run(record));
    return copy;
  }

  /** GroupJoinManager keys by id, so use a private key per run. */
  groupMember(record: AgentRecord): AgentRecord {
    const member = this.snapshot(record);
    member.id = this.run(record).key;
    return member;
  }

  append(anchor: Anchor, append: () => void): void {
    if (this.active(anchor)) append();
    else this.deferred.push({ anchor, append });
  }

  onTree(): void {
    const pending = this.deferred;
    this.deferred = [];
    for (const { anchor, append } of pending) this.append(anchor, append);
  }
}
