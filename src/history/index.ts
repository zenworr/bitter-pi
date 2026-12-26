import { randomUUID } from 'node:crypto';
import type { BigIntStats } from 'node:fs';
import { lstat, open, rename, rm, type FileHandle } from 'node:fs/promises';
import { privateDir } from '../shared/disk.cjs';
import { join, dirname } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { onSessionClose } from '../shared/session-close.ts';
import type { ExtensionAPI, ExtensionContext, SessionEntry } from '@earendil-works/pi-coding-agent';
import { registerHistory } from '../shared/history-tool.ts';

import { walk } from '../shared/branch.ts';
import { transcript } from '../shared/transcript.ts';
import { addHistoryNote } from '../shared/history-note.ts';

type Manager = ExtensionContext['sessionManager'];

// Waiters share the checked suffix, never the appended rows. On a fork we
// can still reach the captured leaf without passing the last checked head.
function stillValid(sm: Manager, file: View) {
  const head = sm.getLeafEntry();
  for (const entry of walk(sm, head)) {
    if (entry === file.leaf || entry === file.checked) {
      file.checked = head;
      return true;
    }
    if (entry.type === 'context_edit' || entry.type === 'branch_summary') return false;
  }
  return !file.leaf;
}

type View = {
  dir: string;
  handle: FileHandle;
  stamp: BigIntStats;
  leaf: SessionEntry | undefined;
  checked?: SessionEntry;
  count: number;
};
const filename = (dir: string) => join(dir, 'history.jsonl');
async function discard({ dir, handle }: { dir: string; handle?: FileHandle }) {
  try {
    await handle?.close();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function intact({ dir, stamp }: View) {
  const s = await lstat(filename(dir), { bigint: true }).catch(() => null);
  return (
    s && s.dev === stamp.dev && s.ino === stamp.ino && s.ctimeNs === stamp.ctimeNs &&
    s.mtimeNs === stamp.mtimeNs && s.size === stamp.size && s.mode === stamp.mode
  );
}

// Walk backwards until the cached leaf, then write forwards. Remove edits as
// we pass their targets: only unresolved edits can affect the cached rows.
async function snapshot(
  sm: Manager,
  leaf: View['leaf'],
  old: View | undefined,
  signal: AbortSignal,
): Promise<View> {
  if (old && leaf === old.leaf && (await intact(old))) return old;
  const pending: SessionEntry[] = [];
  const edited = new Set<string>();
  let base: View | undefined;
  let start = performance.now();
  let dir = old?.dir,
    handle = old?.handle;
  try {
    for (const entry of walk(sm, leaf)) {
      if (old && entry === old.leaf && !edited.size && (await intact(old))) {
        base = old;
        break;
      }
      if (entry.type === 'context_edit') edited.add(entry.targetId);
      if (entry.type === 'message' || entry.type === 'custom_message' || entry.type === 'compaction' || entry.type === 'branch_summary') {
        if (!edited.delete(entry.id)) pending.push(entry);
      }
      if (performance.now() - start > 3) {
        await setImmediate(undefined, { signal });
        start = performance.now();
      }
    }
    signal.throwIfAborted();
    if (base && !pending.length) return { ...base, leaf, checked: undefined };
    if (!base && old) await discard(old);
    const stats = { count: base?.count ?? 0 };
    dir = base?.dir ?? privateDir('history');
    // Reuse the original descriptor: the path stays read-only even while appending.
    handle = base?.handle ?? (await open(filename(dir), 'wx', 0o400));
    // The branch walk accumulated newest first. Reverse in place, not in another array.
    await handle.writeFile(transcript(pending.reverse(), stats, signal), { signal });
    const stamp = await handle.stat({ bigint: true });
    return { dir, handle, stamp, leaf, count: stats.count };
  } catch (error) {
    if (dir) await discard({ dir, handle });
    throw error;
  }
}

// One export per run. Rename its private directory at settlement:
// the old path disappears, no bytes are copied, and the file's own change time stays intact.
export function historyFiles(idleMs = 120_000) {
  type Scope = {
    controller: AbortController;
    waiters: number;
    view?: View;
    build?: Promise<View>;
    leaf?: SessionEntry;
  };
  let active: Scope | undefined;
  let idle: View | undefined, timer: NodeJS.Timeout | undefined;
  const closing = new Set<Promise<void>>();
  let generation = 0;
  function take() {
    clearTimeout(timer);
    const file = idle;
    idle = undefined;
    return file;
  }
  async function get(sm: Manager, signal?: AbortSignal) {
    signal?.throwIfAborted();
    const run: Scope = active ??= { controller: new AbortController(), waiters: 0 };
    const { controller } = run;
    // Share simultaneous reads at one leaf and serialize refreshes at later leaves.
    const leaf = sm.getLeafEntry();
    if (!run.build) {
      run.build = snapshot(sm, leaf, run.view ?? take(), controller.signal);
    } else if (run.leaf !== leaf) {
      run.build = run.build.then((old) => snapshot(sm, leaf, old, controller.signal));
    }
    run.leaf = leaf;
    const current = run.build;
    // Stop orphaned cold exports. Once a path is published, let appends finish
    // rather than deleting the previous path or leaving a partial row.
    run.waiters++;
    const leave = () => {
      if (!--run.waiters && !run.view && signal?.aborted && active === run) {
        void close(false)?.catch(console.error);
      }
    };
    signal?.addEventListener('abort', leave, { once: true });
    let file: View;
    try {
      file = await current;
      controller.signal.throwIfAborted();
      if (!stillValid(sm, file)) {
        // A queued refresh already owns this descriptor.
        if (run.build === current) {
          run.build = run.view = undefined;
          await discard(file);
        }
        throw new Error('The conversation changed while History was exporting it. Retry.');
      }
      run.view = file;
      if (run.build === current) run.build = undefined;
    } catch (error) {
      if (run.build === current) run.build = run.view = undefined;
      throw error;
    } finally {
      signal?.removeEventListener('abort', leave);
      if (!signal?.aborted) leave();
    }
    // A cancelled waiter must not discard a sibling's snapshot.
    signal?.throwIfAborted();
    return { path: filename(file.dir), count: file.count };
  }
  function close(keep = true) {
    const run = active;
    active = undefined;
    if (!run) return;
    const file = run.build ?? run.view;
    if (!file) return;
    run.controller.abort();
    const done = retire(Promise.resolve(file), keep).finally(() => closing.delete(done));
    closing.add(done);
    return done;
  }
  async function retire(build: Promise<View>, keep: boolean) {
    const epoch = generation;
    const file = await build.catch(() => undefined);
    if (!file) return;
    if (!keep || idle || epoch !== generation) return discard(file);
    const dir = join(dirname(file.dir), 'history-' + randomUUID());
    try {
      await rename(file.dir, dir);
    } catch {
      return discard(file);
    }
    file.dir = dir;
    if (idle || epoch !== generation) return discard(file);
    idle = file;
    timer = setTimeout(() => {
      idle = undefined;
      void discard(file).catch(console.error);
    }, idleMs).unref();
  }
  async function reset() {
    generation++;
    const file = take();
    close(false);
    await Promise.all([file && discard(file), ...closing]);
  }
  return { get, close, reset };
}

export default function history(pi: ExtensionAPI) {
  const files = historyFiles();
  pi.on('context_with_system', ({ messages }) => { addHistoryNote(pi, messages); });
  onSessionClose(pi, files.reset);
  pi.on('session_start', (_, ctx) => {
    registerHistory(pi, ctx, {
      current: (context, signal) => files.get(context.sessionManager, signal),
    });
  });
  pi.on('session_tree', files.reset);
  pi.on('agent_settled', () => files.close());
}
