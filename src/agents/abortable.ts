/**
 * abortable.ts — race a promise against an AbortSignal without cancelling the
 * underlying work.
 *
 * Used by the `get_subagent_result` wait paths (top-level and nested): pressing
 * Esc cancels only the caller's wait; the background children keep running and
 * their results stay unconsumed. The listener is removed on every settle path so the
 * signal accumulates no handlers, and a late settlement of the wrapped promise
 * after an abort is absorbed as a no-op (no unhandled rejection).
 */

/** Await a promise until it settles or the caller cancels, without aborting the underlying work. */
export function abortable<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(signal.reason);

  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const cleanup = () => signal.removeEventListener("abort", onAbort);
    const onAbort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(signal.reason);
    };

    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(value);
      },
      (error: unknown) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(error);
      },
    );
  });
}

/**
 * Wait for a queued or running record to settle, for at most `timeoutMs` when
 * given. Resolves `true` when the timeout ran out first. Only the wait ends —
 * the agent keeps running. Rejects with the signal's reason when the caller
 * cancels. Queued records have no promise until they start, so they are polled.
 */
async function waitForRecord(
  record: { status: string; stopping?: boolean; promise?: Promise<unknown> },
  /** The manager's `awaitStartup` for this record: a worktree copy runs before `promise` exists. */
  startup: () => Promise<unknown>,
  signal: AbortSignal | undefined,
  timeoutMs: number | undefined,
  pollMs: number,
): Promise<boolean> {
  const timeout = timeoutMs === undefined ? undefined : AbortSignal.timeout(timeoutMs);
  const combined = timeout && signal ? AbortSignal.any([signal, timeout]) : timeout ?? signal;
  try {
    while (record.status === "queued") {
      await abortable(new Promise<void>(resolve => setTimeout(resolve, pollMs)), combined);
    }
    await abortable(startup().catch(() => {}), combined);
    if (record.promise) await abortable(record.promise, combined);
    return false;
  } catch (err) {
    if (timeout?.aborted && !signal?.aborted) return true;
    throw err;
  }
}

/** A record to wait for, with the manager's `awaitStartup` for it. */
interface RecordWait {
  record: Parameters<typeof waitForRecord>[0];
  startup: () => Promise<unknown>;
}

/**
 * Wait for several records: until every one settles (`all`) or the first one
 * does (`any`), for at most `timeoutMs` when given. Resolves `true` when the
 * timeout ran out first. As with `waitForRecord`, only the wait ends.
 */
export async function waitForRecords(
  waits: readonly RecordWait[],
  mode: "all" | "any",
  signal: AbortSignal | undefined,
  timeoutMs: number | undefined,
  pollMs: number,
): Promise<boolean> {
  if (waits.length === 0) return false;
  if (waits.length === 1) return waitForRecord(waits[0].record, waits[0].startup, signal, timeoutMs, pollMs);
  // Ends the waits that lost an `any` race, so none keeps polling.
  const done = new AbortController();
  const combined = signal ? AbortSignal.any([signal, done.signal]) : done.signal;
  const pending = waits.map(w => waitForRecord(w.record, w.startup, combined, timeoutMs, pollMs));
  try {
    return mode === "any" ? await Promise.race(pending) : (await Promise.all(pending)).some(Boolean);
  } finally {
    done.abort();
  }
}
