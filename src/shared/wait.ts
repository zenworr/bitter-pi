import { setImmediate } from 'node:timers/promises';
import type { Lineage } from './children.ts';
import { recipient, withdraw, type Message } from './mail.ts';
import { later, cancel } from './timer.ts';

export interface Target {
  line?: Lineage; // absent for a saved result
  controlled: boolean;
  inherited?: boolean;
  view(output: boolean): object;
  write?(input: string | null, signal?: AbortSignal): Promise<void>;
}
export interface Selection {
  messageFrom?: string;
  completionOf?: string | string[];
  mode?: 'any' | 'all';
  timeout_ms?: number;
}
type Result = { event: 'closed' | 'ready' | 'timeout' | 'interrupted'; pendingResume?: boolean; message?: Message; results?: object[] };

// A waiter owns its subscriptions. Promise.race against a long-lived job's done
// promise would retain one reaction per timeout until that job actually exits.
export async function wait(
  caller: Lineage,
  args: Selection,
  lookup: (id: string) => Target | undefined,
  moves: Set<() => void>,
  signal?: AbortSignal,
  direct = false
): Promise<Result> {
  const { completionOf, messageFrom, mode, timeout_ms } = args;
  const box = caller.box;
  if (!box || box.closed) throw Error('Caller is closed.');
  if (completionOf !== undefined && messageFrom !== undefined) throw Error('Choose completionOf or messageFrom.');
  if (mode && completionOf === undefined) throw Error('mode requires completionOf.');
  const sources = new Set<Lineage>();
  let hasResult = false;
  const ids = completionOf === undefined ? undefined : [completionOf].flat();
  if (ids && !ids.length) throw Error('Expected at least one ID.');
  const targets = ids?.map(id => {
    const t = lookup(id);
    if (!t?.controlled) throw Error(`Unknown or uncontrolled process: ${id}`);
    if (!t.line || t.line.done) hasResult = true;
    else sources.add(t.line);
    return t;
  });
  const bound = messageFrom === undefined ? undefined : lookup(messageFrom)?.line;
  if (bound && !bound.done) sources.add(bound);
  let remaining = sources.size;
  const result = Promise.withResolvers<Result>();
  const bare = !Object.keys(args).length;
  const timedInbox = !targets && messageFrom === undefined && timeout_ms !== undefined && timeout_ms > 0;
  const interruptible = direct || (!caller.parent && (bare || timedInbox));
  let settled = false, drainingAgents = false;
  let unlisten: (() => void) | undefined;
  const abort = (error: unknown) => {
    settled = true;
    unlisten?.();
    result.reject(error);
  };
  const interrupt = () => {
    if (direct || bare) return abort(Error('Wait interrupted by user steering.'));
    settled = true;
    unlisten?.();
    result.resolve({ event: 'interrupted' });
  };
  const stop = () => abort(signal?.reason);
  function check(expired = false) {
    if (settled) return;
    if (caller.away || caller.done || (box!.closed && !drainingAgents)) return abort(Error('Caller disconnected.'));
    if (targets) {
      const ready = mode === 'any' ? hasResult : remaining === 0;
      if (!ready && !expired) return;
      settled = true;
      for (const { line } of targets) if (line?.done && line.notice?.recipient === box) withdraw(line);
      result.resolve({ event: ready ? 'ready' : 'timeout', results: targets.map(t => t.view(true)) });
      return;
    }
    if (bare && interruptible && box!.steering?.()) return interrupt();
    const item = bound?.away ? undefined : box!.first(messageFrom);
    // A user-stopped sender may still owe this inbox a final notice.
    const closed = messageFrom !== undefined && (!bound || bound.away || bound.done ||
      (bound.cancelled && (bound.cancelled === 'caller' || recipient(bound) !== box)));
    if (!item && !closed && !expired) return;
    settled = true;
    unlisten?.();
    if (item) {
      box!.remove(item);
      result.resolve({ event: 'ready', message: item.message });
    } else if (closed && bound?.box?.parked && !bound.away) result.resolve({ event: 'closed', pendingResume: true });
    else result.resolve({ event: closed ? 'closed' : 'timeout' });
  }
  // One update per finishing invocation; walk the full selection only at
  // collection or when navigation may have invalidated a previously bound ID.
  function update(line: Lineage) {
    if (line.away && targets) return abort(Error('Work left the selected branch.'));
    if (line.done) {
      remaining--;
      hasResult = true;
    }
    check();
  }
  function moved() {
    // Resuming a failed lead returns control of its children immediately,
    // including waits that the supervisor started before the resume.
    if (targets?.some(t => t.inherited && !lookup(t.line!.id)?.controlled))
      return abort(Error('Cannot collect an uncontrolled process after its parent resumed.'));
    if (targets?.some(t => t.line?.away)) return abort(Error('Work left the selected branch.'));
    // Shutdown drains agent invocations to final states, but can abandon jobs.
    // Check once at inbox closure, not on every remaining completion.
    if (box!.closed && !caller.parent && targets)
      drainingAgents = targets.every(({ line }) => !line || line.done || line.invocation);
    check();
  }
  signal?.throwIfAborted();
  check(timeout_ms === 0);
  // Steering may already be queued when the tool starts. Don't interrupt a
  // poll or a selection that can return a result without waiting.
  if (!settled && interruptible && box.steering?.()) {
    interrupt();
    // A script can retry while the same correction is still pending.
    if (!direct) await setImmediate();
  }
  if (settled) {
    // Let process exits and cancellation run even in tight Code Mode polling loops.
    if (timeout_ms === 0) await setImmediate();
    return result.promise;
  }
  if (!targets) unlisten = box.listen(messageFrom, check);
  if (interruptible) box.interruptible.add(interrupt);
  // A pending promise alone cannot keep a headless Pi process alive.
  const timer = later(() => check(true), timeout_ms ?? Infinity, true);
  for (const line of sources) (line.listeners ??= new Set()).add(update);
  moves.add(moved);
  signal?.addEventListener('abort', stop, { once: true });
  try {
    return await result.promise;
  } finally {
    cancel(timer);
    signal?.removeEventListener('abort', stop);
    moves.delete(moved);
    box.interruptible.delete(interrupt);
    for (const line of sources) line.listeners?.delete(update);
  }
}
