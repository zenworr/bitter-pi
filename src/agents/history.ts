import { createReadStream } from "node:fs";
import { link, open, writeFile } from "node:fs/promises";
import { snapshots } from "../shared/snapshots.ts";
import { transcript } from "../shared/transcript.ts";
import { CURRENT_SESSION_VERSION, type ExtensionContext, type FileEntry, type SessionEntry, SessionManager } from "@earendil-works/pi-coding-agent";
import { setImmediate } from "node:timers/promises";
import { walk } from "../shared/branch.ts";
import type { RecordData } from './types.ts';

type Manager = ExtensionContext["sessionManager"];
type Saved = { file: string; leafId: string; parent: Manager; policy?: 'completed' | 'interrupted' };
export type HistoryAnchor<M extends Manager = Manager> = { manager: M; leaf: SessionEntry | undefined; session: string };

// Capture before queueing. A later /tree or another turn cannot expand this grant.
export function captureHistory<M extends Manager>(manager: M): HistoryAnchor<M> {
  return { manager, leaf: manager.getLeafEntry(), session: manager.getSessionId() };
}

export function savedPolicy(record: RecordData): Saved['policy'] {
  if (record.status === 'completed') return 'completed';
  if (record.status === 'unknown' && record.interrupted) return 'interrupted';
}

// Only idle cache warming may follow the saved leaf, except when the original
// parent (not a fork) recovers work written after an interrupted checkpoint.
export function matchesSavedLeaf({ manager, leaf }: HistoryAnchor, leafId: string, interruptedParent?: string): boolean {
  const recover = interruptedParent && interruptedParent === manager.getHeader()?.parentSession;
  for (const entry of walk(manager, leaf)) {
    if (entry.id === leafId) return true;
    if (!recover && (entry.type !== 'usage' || entry.kind !== 'cache_warm')) break;
  }
  return false;
}

// A fork copies the worker record, not its transcript. Follow only the session
// headers, and only when opening a worker created before the fork.
async function forkedFrom(path: string | undefined, owner: string, signal: AbortSignal) {
  const seen = new Set<string>();
  while (path && !seen.has(path)) {
    if (path === owner) return true;
    seen.add(path);
    const file = await open(path, 'r');
    try {
      for await (const line of file.readLines({ signal, highWaterMark: 4096 })) {
        const header = JSON.parse(line);
        if (header?.type !== 'session' || typeof header.parentSession !== 'string') return false;
        path = header.parentSession;
        break;
      }
    } finally { await file.close(); }
  }
  return false;
}

// SessionManager.open can rewrite empty or legacy files. Load read-only, without
// blocking on the entire file or accepting a later run's branch as this one's.
export async function readSaved({ file, leafId, parent, policy }: Omit<Saved, 'leafId'> & { leafId?: string }, signal: AbortSignal): Promise<HistoryAnchor<SessionManager>> {
  try {
    const entries: FileEntry[] = [];
    // Decode per line so one wide character doesn't widen the whole chunk.
    const tail: Buffer[] = [];
    for await (const chunk of createReadStream(file, { signal, highWaterMark: 256 * 1024 })) {
      let start = 0;
      for (let end = chunk.indexOf(10); end !== -1; end = chunk.indexOf(10, start)) {
        if (tail.length) {
          tail.push(chunk.subarray(start, end));
          entries.push(JSON.parse(Buffer.concat(tail).toString()));
          tail.length = 0;
        } else if (end > start) entries.push(JSON.parse(chunk.toString("utf8", start, end)));
        start = end + 1;
      }
      if (start < chunk.length) tail.push(chunk.subarray(start));
    }
    // A final interrupted write can follow a complete checkpoint. Never skip
    // malformed interior lines: they can contain ancestry or context edits.
    if (tail.length) {
      try { entries.push(JSON.parse(Buffer.concat(tail).toString())); }
      catch (error) { if (!(error instanceof SyntaxError)) throw error; }
    }
    const header = entries[0];
    // A missing session ID turns SDK disposal into global cleanup. V1 has no
    // stable branch IDs; Pi migrates v2 message roles losslessly in memory.
    if (header?.type === "session" && typeof header.id === "string" && header.id.trim() &&
      (header.version === 2 || header.version === CURRENT_SESSION_VERSION) &&
      (!header.parentSession || header.parentSession === parent.getSessionFile()
      || await forkedFrom(parent.getHeader()?.parentSession, header.parentSession, signal))) {
      const ids = new Set<string>();
      for (let i = 1; i < entries.length; i++) {
        const entry = entries[i];
        if (entry.type === 'session' || !entry.id || ids.has(entry.id) || (entry.parentId && !ids.has(entry.parentId)))
          throw Error('Broken child session chain.');
        ids.add(entry.id);
      }
      const history = captureHistory(SessionManager.inMemory(header.cwd, undefined, entries));
      // A warm resume appends to the same file. Export only the completed run's branch.
      if (policy === 'completed' && leafId) history.leaf = history.manager.getEntry(leafId);
      const recoveryParent = policy === 'interrupted' ? parent.getSessionFile() : undefined;
      if (history.leaf && (leafId === undefined || matchesSavedLeaf(history, leafId, recoveryParent))) return history;
    }
  } catch (error) {
    signal.throwIfAborted();
    const { code, path } = error as NodeJS.ErrnoException;
    if (code && path && path !== file) throw Error(`Agent conversation unavailable: could not read fork history at ${path} (${code}).`);
    throw Error('Agent conversation unavailable: ' + (code ? `could not read the saved file (${code}).`
      : `the saved file is damaged (${error instanceof SyntaxError ? 'invalid JSON' : 'broken message order'}).`));
  }
  throw Error('Agent conversation unavailable: the saved file is unsupported or does not match this run.');
}

// Trailing acceptance records, labels and charges don't add transcript rows.
// Cache the preceding evidence position so fan-out doesn't walk the same suffix.
// An in-memory manager can reuse entries from another session, but not its grants.
const positions = new WeakMap<Manager, WeakMap<SessionEntry, SessionEntry | undefined>>();
export function evidence({ manager, leaf }: HistoryAnchor) {
  let previous = positions.get(manager);
  if (!previous) positions.set(manager, previous = new WeakMap());
  const skipped: SessionEntry[] = [];
  while (leaf && !['message', 'context_edit', 'compaction', 'custom_message', 'branch_summary'].includes(leaf.type)) {
    if (previous.has(leaf)) { leaf = previous.get(leaf); break; }
    skipped.push(leaf);
    leaf = leaf.parentId ? manager.getEntry(leaf.parentId) : undefined;
  }
  for (const e of skipped) previous.set(e, leaf);
  return leaf;
}
function valid({ manager, leaf, session }: HistoryAnchor) {
  if (session !== manager.getSessionId() || (leaf && manager.getEntry(leaf.id) !== leaf)) throw Error('History unavailable.');
}
async function write(path: string, source: HistoryAnchor, signal: AbortSignal) {
  const edited = new Set<string>(), entries: SessionEntry[] = [];
  let start = performance.now();
  for (const e of walk(source.manager, source.leaf)) {
    if (e.type === 'context_edit') edited.add(e.targetId);
    else if (!edited.has(e.id) && ['message', 'compaction', 'custom_message', 'branch_summary'].includes(e.type)) entries.push(e);
    if (performance.now() - start > 3) { await setImmediate(undefined, { signal }); start = performance.now(); }
  }
  const stats = { count: 0 };
  await writeFile(path, transcript(entries.reverse(), stats, signal), { flag: 'wx', mode: 0o400, signal });
  valid(source);
  return stats.count;
}

// Identical immutable snapshots share one write. Each caller gets a private
// hard link, so ending any one run cannot invalidate the others' paths.
function share(source: HistoryAnchor) {
  const files = snapshots('history');
  return { files, readers: 0, build: files.create((path, signal) => write(path, source, signal)) };
}
const builds = new WeakMap<Manager, WeakMap<SessionEntry, ReturnType<typeof share>>>();
export function historyFiles() {
  const files = snapshots('agents');
  const release = new Set<() => Promise<void>>();
  return {
    write: files.write,
    async get(source: HistoryAnchor | Saved, signal?: AbortSignal, live = false) {
      signal?.throwIfAborted();
      return files.create(async (path, active) => {
        active.throwIfAborted();
        if ('file' in source) return write(path, await readSaved(source, active), active);
        valid(source);
        const { manager, leaf } = source;
        const key = evidence(source);
        if (!key) return write(path, source, active);
        let cache = builds.get(manager);
        if (!cache) builds.set(manager, cache = new WeakMap());
        const shared = cache.get(key) ?? share({ ...source, leaf: key });
        cache.set(key, shared);
        shared.readers++;
        async function drop() {
          if (!release.delete(drop) || --shared.readers) return;
          cache!.delete(key!);
          await shared.files.reset();
        }
        release.add(drop);
        // A cancelled reader mustn't wait for everyone else's multi-GB write.
        const cancelled = Promise.withResolvers<never>();
        const abort = () => cancelled.reject(active.reason);
        active.addEventListener('abort', abort, { once: true });
        try {
          const file = await Promise.race([shared.build, cancelled.promise]);
          active.throwIfAborted();
          await link(file.path, path);
          valid(source);
          if (live) {
            let current = manager.getLeafEntry();
            while (current !== leaf) {
              if (!current || current.type === 'context_edit') throw Error('History changed. Retry.');
              current = current.parentId ? manager.getEntry(current.parentId) : undefined;
            }
          }
          return file.count;
        } catch (error) { await drop(); throw error; }
        finally { active.removeEventListener('abort', abort); }
      }, signal);
    },
    async reset() { await Promise.all([...Array.from(release, drop => drop()), files.reset()]); },
  };
}
