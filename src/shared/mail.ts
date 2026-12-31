import type { Lineage } from './children.ts';

export type Message = {
  from: string; invocation?: number; timestamp: number; input?: string; completion?: object;
  undelivered?: { timestamp: number; reason: 'stopped' | 'unavailable' };
};
export type Letter = { source: Lineage; message: Message; recipient: Inbox; replyTo?: Inbox; receipt?: (sent: boolean) => void };

// Keep only active or undelivered subtrees on the downward links. An independent
// job still knows its ancestors after their sessions and results have gone away.
export function attach(line: Lineage, stop: () => void) {
  line.stop = stop;
  if (line.parent) (line.parent.children ??= new Set()).add(line);
}
function release(line: Lineage) {
  while (line.parent && line.done && !line.children?.size && !line.notice && !line.box?.parked) {
    line.parent.children?.delete(line);
    line = line.parent;
  }
}
export function withdraw(line: Lineage) {
  if (line.notice) line.notice.recipient.remove(line.notice, false);
}
export function subtree(line: Lineage) {
  const tree = [line];
  for (const item of tree) if (item.children) for (const child of item.children) tree.push(child);
  return tree;
}
export function cancelTree(line: Lineage, by: NonNullable<Lineage['cancelled']> = 'caller') {
  // Only callers can withdraw their own notices. A late stop by a
  // supervisor must not remove a result waiting for the failed lead.
  if (line.done && !line.box?.parked) {
    if (by === 'caller') withdraw(line);
    return;
  }
  // Closing a program forwards pending notices synchronously. Withdraw the
  // entire subtree's notices before any of its inboxes can close.
  const tree = subtree(line);
  for (const item of tree) {
    item.cancelled = item === line ? by : 'caller';
    if (item.cancelled === 'caller') withdraw(item);
  }
  for (const item of tree) {
    if (item.invocation) {
      item.box?.reject(item, 'stopped');
      if (item.done) discard(item);
    }
    for (const notify of item.listeners ?? []) notify(item);
    item.stop?.();
  }
}

// A message is in both indices or neither. Set insertion order is arrival order.
// A listener belongs to one outstanding wait, never to the retained result.
export class Inbox {
  readonly queued = new Set<Letter>();
  private bySender = new Map<string, Set<Letter>>();
  // A wildcard wait competes only with the oldest wait for this sender.
  private readers = new Map<string | undefined, Map<() => void, number>>();
  private order = 0;
  readonly interruptible = new Set<() => void>();
  directWaits?: Set<string>;
  // Menu input shares the inbox lifetime, not the queues that wait() can read.
  corrections?: { text: string; timestamp: number; replyTo?: Inbox }[];
  wake?: (pending: boolean) => void;
  occupied?: () => void;
  private visible = false;
  private pending = 0;
  changed?: () => void;
  closed = false;
  parked = false;
  get size() { return this.pending + (this.corrections?.length ?? 0); }

  // The main session checks Pi's own steering queue instead.
  steering() { return !!this.corrections?.length; }
  correct(text: string, replyTo?: Inbox) {
    (this.corrections ??= []).push({ text, timestamp: Date.now(), replyTo });
    for (const interrupt of this.interruptible) interrupt();
    this.changed?.();
  }

  listen(id: string | undefined, read: () => void) {
    let group = this.readers.get(id);
    if (!group) this.readers.set(id, (group = new Map()));
    group.set(read, this.order++);
    return () => {
      if (group.delete(read) && !group.size) this.readers.delete(id);
    };
  }
  first(id?: string) {
    const queue = id === undefined ? this.queued : this.bySender.get(id);
    if (queue) for (const item of queue) if (!item.source.away) return item;
  }
  // A resume can replace the live record before an earlier notice arrives.
  // Navigation can make that saved invocation current again.
  notice(id: string, invocation?: number) {
    for (const item of this.bySender.get(id) ?? [])
      if (item.receipt && !item.source.away && item.source.invocation === invocation) return item.source;
  }
  post(source: Lineage, data: Pick<Message, 'input' | 'completion' | 'undelivered'>, receipt?: Letter['receipt']) {
    if (this.closed) throw Error('Recipient is closed.');
    const { id: from, invocation } = source;
    const letter: Letter = { source, recipient: this, message: { from, invocation, timestamp: Date.now(), ...data }, receipt };
    // A sender can resume with this same inbox before the recipient stops.
    if (data.input !== undefined) letter.replyTo = source.box;
    if (receipt) source.notice = letter;
    this.accept(letter);
    return letter.message.timestamp;
  }
  private accept(item: Letter) {
    const { from } = item.message;
    item.recipient = this;
    this.queued.add(item);
    let index = this.bySender.get(from);
    if (!index) this.bySender.set(from, (index = new Set()));
    index.add(item);
    if (!item.source.away) this.pending++;
    // A visible letter settles the oldest matching wait. If steering interrupts
    // it instead, the next reader gets a chance at the same letter.
    while (this.readers.size && !item.source.away && this.queued.has(item)) {
      const any = this.readers.get(undefined)?.entries().next().value;
      const target = this.readers.get(from)?.entries().next().value;
      const next = any && target ? (any[1] < target[1] ? any : target) : any ?? target;
      if (!next) break;
      next[0]();
    }
    this.refresh(true);
    this.changed?.();
  }
  // Recount in the existing navigation pass, before waiting readers run.
  navigate(path: Set<string>) {
    this.pending = 0;
    for (const { source } of this.queued) {
      source.away = !!source.anchor && !path.has(source.anchor);
      if (!source.away) this.pending++;
    }
  }
  // Only the root observes occupancy. A waiting reader may already have
  // consumed the letter synchronously, without leaving any pending mail.
  refresh(posted = false) {
    if (this.closed || !(this.wake || this.occupied)) return;
    const visible = this.pending > 0;
    if (this.visible !== visible) {
      this.visible = visible;
      this.occupied?.();
      if (!visible) this.wake?.(false);
    }
    if (posted && visible) this.wake?.(true);
  }
  private unlink(item: Letter) {
    if (!this.queued.delete(item)) return;
    if (!item.source.away) this.pending--;
    const { from } = item.message;
    const index = this.bySender.get(from)!;
    index.delete(item);
    if (!index.size) this.bySender.delete(from);
    return true;
  }
  remove(item: Letter, sent = true) {
    if (!this.unlink(item)) return;
    if (item.receipt) {
      item.source.notice = undefined;
      item.receipt(sent);
      release(item.source);
    }
    this.refresh();
  }
  // Tell only the original sender. Neither the message nor an approval is replayed.
  reject(line: Lineage, reason: 'stopped' | 'unavailable') {
    for (const { timestamp, replyTo } of this.corrections ?? [])
      if (replyTo && !replyTo.closed) replyTo.post(line, { undelivered: { timestamp, reason } });
    this.corrections = undefined;
    for (const item of this.queued) {
      if (item.message.input === undefined) continue;
      this.remove(item, false);
      const { source, replyTo } = item;
      if (replyTo && !replyTo.closed && !source.cancelled)
        replyTo.post(line, { undelivered: { timestamp: item.message.timestamp, reason } });
    }
  }
  // Ordinary mail and agent notices stay here until resume. Independent jobs
  // still report to the nearest running ancestor, just as on normal completion.
  park() {
    this.parked = true;
    for (const item of this.queued) if (item.receipt && !item.source.invocation) {
      const next = recipient(item.source);
      if (next) {
        this.unlink(item);
        next.accept(item);
      } else this.remove(item, false);
    }
  }
  close() {
    if (this.closed) return;
    this.closed = true;
    this.wake = this.occupied = undefined;
    this.parked = false;
    this.visible = false;
    for (const item of this.queued) {
      const next = item.receipt && !item.source.invocation && recipient(item.source);
      if (next) next.accept(item);
      else this.remove(item, false);
    }
    this.pending = 0;
    this.corrections = undefined;
    this.queued.clear();
    this.bySender.clear();
    for (const group of this.readers.values()) for (const read of group.keys()) read();
    this.changed?.();
  }
}

export function recipient(line: Lineage): Inbox | undefined {
  for (let p = line.parent; p; p = p.parent) {
    if (p.box && !p.box.closed && (!p.box.parked || line.invocation) && (p === line.parent || p.invocation || !p.parent)) return p.box;
    if (line.invocation) break;
  }
}
// Keep invocation IDs and outstanding waiters distinct. Only live delegate
// branches and their inbox move; independent jobs retain their original route.
export function resumeInbox(previous: Lineage, next: Lineage) {
  const box = previous.box!;
  previous.box = undefined;
  next.box = box;
  box.parked = false;
  for (const child of previous.children ?? []) if (child.invocation) {
    previous.children!.delete(child);
    (next.children ??= new Set()).add(child);
    child.parent = next;
    // The resumed conversation can now affect all of this child's work.
    for (const line of subtree(child)) line.anchor = next.anchor;
  }
  release(previous);
}
export function discard(line: Lineage) {
  line.box?.close();
  line.box = undefined;
  release(line);
}
export function finish(line: Lineage, completion?: object, receipt?: Letter['receipt']) {
  line.stop = undefined;
  if (!line.invocation) line.agentIds = undefined;
  if (!line.box?.parked) discard(line);
  const to = completion && line.cancelled !== 'caller' && recipient(line);
  if (to) to.post(line, { completion }, receipt);
  else receipt?.(false);
  line.done = true;
  for (const notify of line.listeners ?? []) notify(line);
  line.listeners = undefined;
  release(line);
}
