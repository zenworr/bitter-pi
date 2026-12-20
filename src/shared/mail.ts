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
export function below(line: Lineage | undefined, ancestor: Lineage) {
  for (; line; line = line.parent) if (line === ancestor) return true;
  return false;
}
export function withdraw(line: Lineage) {
  if (line.notice) line.notice.recipient.remove(line.notice, false);
}
export function subtree(line: Lineage) {
  const tree = [line];
  for (const item of tree) if (item.children) for (const child of item.children) tree.push(child);
  return tree;
}
export function cancelTree(line: Lineage) {
  if (line.done) return withdraw(line);
  // Closing a program forwards pending notices synchronously. Withdraw the
  // entire subtree's notices before any of its inboxes can close.
  const tree = subtree(line);
  for (const item of tree) {
    item.cancelled = true;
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
  readonly readers = new Set<() => void>();
  readonly bare = new Set<() => void>();
  steering?: () => boolean;
  wake?: () => void;
  changed?: () => void;
  closed = false;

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
  private accept(item: Letter) {
    const { from } = item.message;
    item.recipient = this;
    this.queued.add(item);
    let index = this.bySender.get(from);
    if (!index) this.bySender.set(from, (index = new Set()));
    index.add(item);
    this.signal();
  }
  signal() {
    for (const read of this.readers) read();
    if (this.first()) this.wake?.();
    this.changed?.();
  }
  remove(item: Letter, sent = true) {
    if (!this.queued.delete(item)) return;
    const { from } = item.message;
    const index = this.bySender.get(from)!;
    index.delete(item);
    if (!index.size) this.bySender.delete(from);
    if (item.receipt) {
      item.source.notice = undefined;
      item.receipt(sent);
      release(item.source);
    }
  }
  close() {
    if (this.closed) return;
    this.closed = true;
    this.wake = undefined;
    for (const item of this.queued) {
      // Only a job's completion travels up the original chain. Ordinary mail
      // and an agent's own delegates belong to this particular invocation.
      const next = item.receipt && !item.source.invocation && recipient(item.source);
      if (next) next.accept(item);
      else this.remove(item, false);
    }
    this.queued.clear();
    this.bySender.clear();
    this.signal();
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
  line.jobIds = undefined;
  if (!line.invocation) line.agentIds = undefined;
  line.box?.close();
  line.box = undefined;
  const to = completion && !line.cancelled && recipient(line);
  if (to) to.post(line, { completion }, receipt);
  else receipt?.(false);
  line.done = true;
  for (const notify of line.listeners ?? []) notify(line);
  line.listeners = undefined;
  release(line);
}
