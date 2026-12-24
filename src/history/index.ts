import { randomUUID } from 'node:crypto';
import type { BigIntStats } from 'node:fs';
import { lstat, open, rename, rm, type FileHandle } from 'node:fs/promises';
import { privateDir } from '../shared/disk.cjs';
import { join, dirname } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { onSessionClose } from '../shared/session-close.ts';
import type { ExtensionAPI, ExtensionContext, SessionEntry } from '@earendil-works/pi-coding-agent';
import { isCodeMode } from '../shared/loadout.ts';
import { ambiguous, registerHistory } from '../shared/history-tool.ts';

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

// One idle snapshot, never shared by active scripts. Rename its private directory on return:
// the old path disappears, no bytes are copied, and the file's own change time stays intact.
export function historyFiles(idleMs = 120_000) {
  type Scope = {
    controller: AbortController;
    waiters: number;
    owners: number;
    ambiguous?: boolean;
    view?: View;
    build?: Promise<View>;
    leaf?: SessionEntry;
  };
  const scripts = new Map<string, Scope>();
  let idle: View | undefined, timer: NodeJS.Timeout | undefined;
  const closing = new Set<Promise<void>>();
  let generation = 0;
  function take() {
    clearTimeout(timer);
    const file = idle;
    idle = undefined;
    return file;
  }
  async function get(owner: string, sm: Manager, signal?: AbortSignal) {
    signal?.throwIfAborted();
    // An empty owner denotes direct calls, which can span several steps in a run.
    if (!owner && !scripts.has(owner)) start(owner);
    const script = scripts.get(owner);
    if (!script) throw new Error('History request expired. The script ended, the branch changed or the session closed. Ask Pi to export the conversation again.');
    if (script.owners > 1 || script.ambiguous) throw new Error(ambiguous);
    const { controller } = script;
    // Recheck the file stamp once per burst, at the script's original leaf.
    const leaf = owner && (script.build || script.view) ? script.leaf : sm.getLeafEntry();
    if (!script.build) {
      script.build = snapshot(sm, leaf, script.view ?? take(), controller.signal);
    } else if (script.leaf !== leaf) {
      script.build = script.build.then((old) => snapshot(sm, leaf, old, controller.signal));
    }
    script.leaf = leaf;
    const current = script.build;
    // Stop orphaned cold exports. Once a path is published, let appends finish
    // rather than deleting the previous path or leaving a partial row.
    script.waiters++;
    const leave = () => {
      if (!--script.waiters && !script.view && signal?.aborted && scripts.get(owner) === script) {
        void close(owner, false)?.catch(console.error);
        scripts.set(owner, { ...script, controller: new AbortController(), build: undefined });
      }
    };
    signal?.addEventListener('abort', leave, { once: true });
    let file: View;
    try {
      file = await current;
      controller.signal.throwIfAborted();
      if (!stillValid(sm, file)) {
        // A queued direct refresh already owns this descriptor.
        if (script.build === current) {
          script.build = script.view = undefined;
          await discard(file);
        }
        throw new Error('The conversation changed while History was exporting it. Retry.');
      }
      script.view = file;
      if (script.build === current) script.build = undefined;
    } catch (error) {
      if (script.build === current) script.build = script.view = undefined;
      throw error;
    } finally {
      signal?.removeEventListener('abort', leave);
      if (!signal?.aborted) leave();
    }
    // A cancelled waiter must not discard a sibling's snapshot.
    signal?.throwIfAborted();
    return { path: filename(file.dir), count: file.count };
  }
  function close(id: string, keep = true) {
    const script = scripts.get(id);
    scripts.delete(id);
    if (!script) return;
    const file = script.build ?? script.view;
    if (!file) return;
    script.controller.abort();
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
    for (const id of scripts.keys()) close(id, false);
    await Promise.all([file && discard(file), ...closing]);
  }
  function start(id: string) {
    // Pi exposes only the parent ID, not which simultaneous script owns a call.
    const script = scripts.get(id);
    if (script) {
      script.owners++;
      // Even after one ends we cannot tell whose existing file this was.
      if (script.view || script.build) script.ambiguous = true;
    } else scripts.set(id, { controller: new AbortController(), waiters: 0, owners: 1 });
  }
  function end(id: string, keep: boolean) {
    const script = scripts.get(id);
    if (script && !--script.owners) return close(id, keep);
  }
  return { start, end, get, close, reset, has: (id: string) => scripts.has(id) };
}

export default function history(pi: ExtensionAPI) {
  const files = historyFiles();
  const ordinary = new Map<string, number>();
  // Reserve the empty key for run-scoped exports, even when Pi gives a script an empty ID.
  const key = (id: string) => ':' + id;
  pi.on('context_with_system', ({ messages }) => { addHistoryNote(pi, messages); });
  onSessionClose(pi, files.reset);
  pi.on('session_start', (_, ctx) => {
    registerHistory(pi, ctx, {
      owner(parent) {
        // Pi drops an empty parent ID in tool_call. Until that script ends,
        // even a later direct call is indistinguishable from a nested read.
        const id = key(parent ?? '');
        if (!files.has(id) || !isCodeMode(pi.getAllTools().find(t => t.name === 'codemode'))) return '';
        return parent === undefined || ordinary.has(parent) ? null : id;
      },
      current: (owner, context, signal) => files.get(owner, context.sessionManager, signal),
    });
  });
  pi.on('session_tree', files.reset);
  pi.on('agent_settled', () => files.close(''));
  pi.on('tool_execution_start', (e) => {
    const id = e.toolCallId;
    if (e.toolName === 'codemode') files.start(key(id));
    else if (e.toolName !== 'history') ordinary.set(id, (ordinary.get(id) ?? 0) + 1);
  });
  pi.on('tool_execution_end', (e) => {
    const id = e.toolCallId;
    if (e.toolName === 'codemode') return files.end(key(id), !e.isError);
    if (e.toolName === 'history') return;
    const count = ordinary.get(id) ?? 0;
    if (count > 1) ordinary.set(id, count - 1);
    else ordinary.delete(id);
  });
}
