export class CompletionBranches {
    context;
    runs = new WeakMap();
    mentions = new WeakMap();
    deferred = [];
    sequence = 0;
    constructor(context) {
        this.context = context;
    }
    anchor(ctx = this.context()) {
        if (ctx && this.mentions.has(ctx))
            return this.mentions.get(ctx);
        return ctx?.sessionManager?.getLeafId?.() ?? null;
    }
    /** A mention's off-screen model can take a turn before it invokes Agent. */
    mentionContext(ctx) {
        const clone = Object.create(ctx);
        this.mentions.set(clone, this.anchor(ctx));
        return clone;
    }
    active(anchor) {
        if (anchor === null)
            return true;
        const manager = this.context()?.sessionManager;
        if (!manager)
            return false;
        // Walk only as far back as the dispatch, not the whole session on each
        // completion. Check the actual leaf even inside another session_tree hook.
        let id = manager.getLeafId();
        while (id !== null) {
            if (id === anchor)
                return true;
            id = manager.getEntry(id)?.parentId ?? null;
        }
        return false;
    }
    start(record, anchor) {
        this.runs.set(record, { anchor, key: String(++this.sequence), id: record.id });
    }
    run(record) {
        if (!this.runs.has(record))
            this.start(record, this.anchor());
        return this.runs.get(record);
    }
    /** A long turn can outlive the live record or a resume can overwrite it. */
    snapshot(record) {
        const copy = { ...record };
        this.runs.set(copy, this.run(record));
        return copy;
    }
    /** GroupJoinManager keys by id, so use a private key per run. */
    groupMember(record) {
        const member = this.snapshot(record);
        member.id = this.run(record).key;
        return member;
    }
    append(anchor, append) {
        if (this.active(anchor))
            append();
        else
            this.deferred.push({ anchor, append });
    }
    onTree() {
        const pending = this.deferred;
        this.deferred = [];
        for (const { anchor, append } of pending)
            this.append(anchor, append);
    }
}
