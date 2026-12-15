import { addAbortListener } from "node:events";

/** Pace the beginning of work, not its lifetime. Each released caller runs independently. */
export class FairTurnQueue {
  private waiters = new Set<(ready: boolean) => void>();
  private tick?: ReturnType<typeof setImmediate>;
  private stopped = false;

  get closed(): boolean { return this.stopped; }

  /** `true` now or on admission; `false` on abort or close. Recheck context after awaiting. */
  wait(signal?: AbortSignal): boolean | Promise<boolean> {
    if (this.closed || signal?.aborted) return false;
    if (this.tick === undefined) {
      this.schedule();
      return true;
    }
    return new Promise(resolve => {
      // Each live record has its own controller, including members of one tool batch.
      const abort = signal === undefined ? undefined : addAbortListener(signal, () => finish(false));
      const finish = (ready: boolean) => {
        this.waiters.delete(finish);
        abort?.[Symbol.dispose]();
        resolve(ready);
      };
      this.waiters.add(finish);
    });
  }

  private schedule(): void {
    this.tick = setImmediate(() => {
      this.tick = undefined;
      const next = this.waiters.values().next();
      if (next.done) return;
      this.schedule();
      next.value(true);
    });
  }

  close(): void {
    this.stopped = true;
    clearImmediate(this.tick);
    this.tick = undefined;
    for (const finish of this.waiters) finish(false);
  }
}
