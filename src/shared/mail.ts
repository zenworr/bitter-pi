import type { Lineage } from './children.ts';

export type Message = { from: string; invocation?: number; input?: string; completion?: object };
export type Letter = { source: Lineage; message: Message; recipient: Inbox; receipt?: (sent: boolean) => void };

// Keep only active or undelivered subtrees on the downward links. An independent
// job still knows its ancestors after their sessions and results have gone away.
export function attach(line: Lineage, stop: () => void) {
  line.stop = stop;
  if (line.parent) (line.parent.children ??= new Set()).add(line);
}
function release(line: Lineage) {
  while (line.parent && line.done && !line.children?.size && !line.notice) {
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
export function cancelTree(line: Lineage, by: 'caller' | 'user' = 'caller') {
  if (line.done) return withdraw(line);
  // Closing a program forwards pending notices synchronously. Withdraw the
  // entire subtree's notices before any of its inboxes can close.
  // Only the run selected in a menu keeps its requested notice.
  const tree = subtree(line);
  for (const item of tree) {
    item.cancelled = item === line ? by : 'caller';
    withdraw(item);
  }
  for (const item of tree) {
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
  steering?: () => boolean;
  wake?: (pending: boolean) => void;
  occupied?: () => void;
  private visible = false;
  private pending = 0;
  changed?: () => void;
  closed = false;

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
  post(source: Lineage, data: Pick<Message, 'input' | 'completion'>, receipt?: Letter['receipt']) {
    if (this.closed) throw Error('Recipient is closed.');
    const { id: from, invocation } = source;
    const letter: Letter = { source, recipient: this, message: { from, invocation, ...data }, receipt };
    if (receipt) source.notice = letter;
    this.accept(letter);
  }
  private counts(source: Lineage) {
    return (this.wake || this.occupied) && !source.away;
  }
  private accept(item: Letter) {
    const { from } = item.message;
    item.recipient = this;
    this.queued.add(item);
    let index = this.bySender.get(from);
    if (!index) this.bySender.set(from, (index = new Set()));
    index.add(item);
    if (this.counts(item.source)) this.pending++;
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
      if (this.counts(source)) this.pending++;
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
  remove(item: Letter, sent = true) {
    if (!this.queued.delete(item)) return;
    if (this.counts(item.source)) this.pending--;
    const { from } = item.message;
    const index = this.bySender.get(from)!;
    index.delete(item);
    if (!index.size) this.bySender.delete(from);
    if (item.receipt) {
      item.source.notice = undefined;
      item.receipt(sent);
      release(item.source);
    }
    this.refresh();
  }
  close() {
    if (this.closed) return;
    this.closed = true;
    this.wake = this.occupied = undefined;
    this.pending = 0;
    this.visible = false;
    for (const item of this.queued) {
      // Only a job's completion travels up the original chain. Ordinary mail
      // and an agent's own delegates belong to this particular invocation.
      const next = item.receipt && !item.source.invocation && recipient(item.source);
      if (next) next.accept(item);
      else this.remove(item, false);
    }
    this.queued.clear();
    this.bySender.clear();
    for (const group of this.readers.values()) for (const read of group.keys()) read();
    this.changed?.();
  }
}

export function recipient(line: Lineage): Inbox | undefined {
  for (let p = line.parent; p; p = p.parent) {
    if (p.box && !p.box.closed && (p === line.parent || p.invocation || !p.parent)) return p.box;
    if (line.invocation) break;
  }
}
export function finish(line: Lineage, completion?: object, receipt?: Letter['receipt']) {
  line.stop = undefined;
  if (!line.invocation) line.agentIds = undefined;
  line.box?.close();
  line.box = undefined;
  const to = completion && line.cancelled !== 'caller' && recipient(line);
  if (to) to.post(line, { completion }, receipt);
  else receipt?.(false);
  line.done = true;
  for (const notify of line.listeners ?? []) notify(line);
  line.listeners = undefined;
  release(line);
}
