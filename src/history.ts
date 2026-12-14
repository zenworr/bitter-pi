import { randomUUID } from 'node:crypto';
import type { BigIntStats } from 'node:fs';
import { lstat, mkdtemp, open, rename, rm, type FileHandle } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { contentText, registerSessionResourceCleanup } from '@earendil-works/pi-ai';
import {
  parseArgs,
  type ExtensionAPI,
  type ExtensionContext,
  type SessionEntry,
} from '@earendil-works/pi-coding-agent';
import { Type } from 'typebox';

type Manager = ExtensionContext['sessionManager'];

// Pi's getBranch materializes the entire path, even for an incremental read.
function* walk(sm: Manager, leaf: SessionEntry | undefined) {
  for (let e = leaf; e; e = e.parentId ? sm.getEntry(e.parentId) : undefined) yield e;
}
export const ancestors = (sm: Manager) => walk(sm, sm.getLeafEntry());

// Concurrent tools may append. Only inspect the suffix beyond the captured leaf.
function stillValid(sm: Manager, leaf: View['leaf']) {
  for (const entry of ancestors(sm)) {
    if (entry === leaf) return true;
    if (entry.type === 'context_edit' || entry.type === 'branch_summary') return false;
  }
  return !leaf;
}

type View = {
  dir: string;
  handle: FileHandle;
  stamp: BigIntStats;
  leaf: SessionEntry | undefined;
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

// Model-visible arguments are data. Never spread a raw Pi entry or provider block into a row.
function* records(e: SessionEntry) {
  const { id, timestamp } = e;
  if (e.type === 'custom_message' && e.display)
    yield { id, timestamp, role: 'custom', text: contentText(e.content) };
  if (e.type !== 'message') return;
  const m = e.message,
    role = m.role;
  if (role === 'assistant') {
    for (const [i, block] of m.content.entries()) {
      const key = m.content.length === 1 ? id : `${id}:${i + 1}`;
      if (block.type === 'text') yield { id: key, timestamp, role, text: block.text };
      if (block.type === 'toolCall')
        yield {
          id: key,
          timestamp,
          role: 'toolCall',
          tool: block.name,
          namespace: block.namespace,
          callId: block.id,
          arguments: block.arguments,
          argumentsError: block.argumentsError,
        };
    }
  } else if (role === 'user') yield { id, timestamp, role, text: contentText(m.content) };
  else if (role === 'toolResult') {
    const text =
      m.content.length === 1 && m.content[0].type === 'text' ? m.content[0].text : contentText(m.content);
    yield { id, timestamp, role, tool: m.toolName, callId: m.toolCallId, error: m.isError, text };
  } else if (role === 'bashExecution' && !m.excludeFromContext)
    yield {
      id,
      timestamp,
      role,
      command: m.command,
      text: m.output,
      exitCode: m.exitCode,
      cancelled: m.cancelled,
      truncated: m.truncated,
    };
}

async function intact({ dir, stamp }: View) {
  const s = await lstat(filename(dir), { bigint: true }).catch(() => null);
  return (
    s && s.ino === stamp.ino && s.ctimeNs === stamp.ctimeNs && s.size === stamp.size && s.mode === stamp.mode
  );
}

// Walk backwards until the cached leaf, then write forwards. A context edit can reach
// behind that leaf, so finish the walk and rebuild instead of patching earlier rows.
async function snapshot(
  sm: Manager,
  leaf: View['leaf'],
  old: View | undefined,
  signal: AbortSignal,
): Promise<View> {
  const pending: SessionEntry[] = [];
  const edited = new Set<string>();
  let base: View | undefined;
  let start = performance.now();
  let dir = old?.dir,
    handle = old?.handle,
    count = 0;
  try {
    for (const entry of walk(sm, leaf)) {
      if (old && entry === old.leaf && !edited.size && (await intact(old))) {
        base = old;
        break;
      }
      if (entry.type === 'context_edit') edited.add(entry.targetId);
      if ((entry.type === 'message' || entry.type === 'custom_message') && !edited.has(entry.id))
        pending.push(entry);
      if (performance.now() - start > 3) {
        await setImmediate(undefined, { signal });
        start = performance.now();
      }
    }
    signal.throwIfAborted();
    if (base && !pending.length) return { ...base, leaf };
    if (!base && old) await discard(old);
    count = base?.count ?? 0;
    dir = base?.dir ?? (await mkdtemp(join(tmpdir(), 'pi-history-')));
    // Reuse the original descriptor: the path stays read-only even while appending.
    handle = base?.handle ?? (await open(filename(dir), 'wx', 0o400));
    await handle.writeFile(chunks(), { signal });
    const stamp = await handle.stat({ bigint: true });
    return { dir, handle, stamp, leaf, count };
  } catch (error) {
    if (dir) await discard({ dir, handle });
    throw error;
  }

  async function* chunks() {
    const batch = 256 * 1024;
    let buffer = Buffer.allocUnsafe(batch),
      used = 0;
    start = performance.now();
    while (pending.length) {
      if (performance.now() - start > 3) {
        await setImmediate(undefined, { signal });
        start = performance.now();
      }
      for (const row of records(pending.pop()!)) {
        const line = JSON.stringify(row);
        count++;
        // At most three UTF-8 bytes per UTF-16 code unit. Oversized lines bypass the batch.
        const max = 3 * line.length + 1;
        if (used + max > batch) {
          if (used) {
            yield buffer.subarray(0, used);
            buffer = Buffer.allocUnsafe(batch);
            used = 0;
          }
          if (max > batch) {
            yield Buffer.from(line + '\n');
            continue;
          }
        }
        used += buffer.write(line, used);
        buffer[used++] = 10;
      }
    }
    if (used) yield buffer.subarray(0, used);
  }
}

// One idle snapshot, never shared by active scripts. Rename its private directory on return:
// the old path disappears, no bytes are copied, and the file's own change time stays intact.
export function historyFiles(idleMs = 120_000) {
  type Scope = { controller: AbortController; file?: Promise<View>; leaf?: SessionEntry };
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
    if (!script) throw new Error('History request expired.');
    const { controller } = script;
    const active = signal ? AbortSignal.any([controller.signal, signal]) : controller.signal;
    const leaf = sm.getLeafEntry();
    if (!owner && script.file && script.leaf !== leaf) {
      script.file = script.file.then((old) => snapshot(sm, leaf, old, active));
    }
    script.leaf = leaf;
    const current = (script.file ??= snapshot(sm, leaf, take(), active));
    let file: View;
    try {
      file = await current;
      controller.signal.throwIfAborted();
      if (!stillValid(sm, file.leaf)) {
        await discard(file);
        throw new Error('History changed. Retry.');
      }
    } catch (error) {
      if (script.file === current) script.file = undefined;
      throw error;
    }
    // A cancelled waiter must not discard a sibling's snapshot.
    signal?.throwIfAborted();
    return { path: filename(file.dir), count: file.count };
  }
  function close(id: string, keep = true) {
    const script = scripts.get(id);
    scripts.delete(id);
    if (!script?.file) return;
    script.controller.abort();
    const done = retire(script.file, keep).finally(() => closing.delete(done));
    closing.add(done);
    return done;
  }
  async function retire(build: Promise<View>, keep: boolean) {
    const epoch = generation;
    const file = await build.catch(() => undefined);
    if (!file) return;
    if (!keep || idle || epoch !== generation) return discard(file);
    const dir = join(tmpdir(), 'pi-history-' + randomUUID());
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
    scripts.set(id, { controller: new AbortController() });
  }
  return { start, get, close, reset };
}

export function registerHistory(pi: ExtensionAPI) {
  // Respect exact CLI opt-outs from the previous tool during an in-place upgrade.
  const { tools, excludeTools } = parseArgs(process.argv.slice(2));
  if (excludeTools?.includes('recall') || tools?.includes('-recall')) return;
  const files = historyFiles();
  let release: (() => void) | undefined;
  pi.on('session_start', (_, ctx) => {
    release?.();
    const defaults = pi.getSettings().defaultTools;
    if (defaults?.includes('-recall') && !defaults.includes('+history_file')) {
      pi.setActiveTools(pi.getActiveTools().filter((name) => name !== 'history_file'));
    }
    const id = ctx.sessionManager.getSessionId();
    release = registerSessionResourceCleanup((session) => {
      if (!session || session === id) {
        release?.();
        void files.reset().catch(console.error);
      }
    });
  });
  pi.on('session_shutdown', () => {
    release?.();
    return files.reset();
  });
  pi.on('session_tree', files.reset);
  pi.on('agent_end', () => files.close(''));
  pi.on('tool_execution_start', (e) => {
    if (e.toolName === 'codemode') files.start(e.toolCallId);
  });
  pi.on('tool_execution_end', (e) => {
    if (e.toolName === 'codemode') return files.close(e.toolCallId, !e.isError);
  });
  pi.registerTool({
    name: 'history_file',
    label: 'History',
    promptSnippet: 'Current branch messages and tool activity as chronological JSONL',
    promptGuidelines: ['The history_file path expires at the end of the run (in Code Mode, at script end).'],
    description:
      'Read-only JSONL of this branch, oldest first, including compacted history. Rows: id, timestamp, role, text or tool arguments. callId pairs tool calls with results. Returns path and row count.',
    parameters: Type.Object({}),
    outputSchema: Type.Object({ path: Type.String(), count: Type.Integer() }),
    async execute(call, _args, signal, _update, ctx) {
      // Pi ToolCallEventBase specifies nested IDs as <parent id>/<n>.
      const owner = call.slice(0, Math.max(0, call.lastIndexOf('/')));
      const structuredContent = await files.get(owner, ctx.sessionManager, signal);
      const content = owner ? [] : [{ type: 'text' as const, text: JSON.stringify(structuredContent) }];
      return { content, details: {}, structuredContent };
    },
  });
}
