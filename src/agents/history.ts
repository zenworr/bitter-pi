import { createReadStream } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { transcriptCard } from "../shared/activity.ts";
import { transcript, transcriptDescription } from "../shared/transcript.ts";
import { defineTool, type ExtensionContext, type FileEntry, type SessionEntry, SessionManager, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

type Manager = ExtensionContext["sessionManager"];
type Saved = { file: string; leafId: string; parent: Manager };
type ResolveAgent = (id: string, ctx: ExtensionContext) => Manager | Saved | undefined;
export type HistoryAnchor = { manager: Manager; leaf: SessionEntry | undefined; session: string };

// Capture before queueing. A later /tree or another turn cannot expand this grant.
export function captureHistory(manager: Manager): HistoryAnchor {
  return { manager, leaf: manager.getLeafEntry(), session: manager.getSessionId() };
}

// Idle cache warming can append usage after the parent records completion.
export function matchesSavedLeaf({ manager, leaf }: HistoryAnchor, leafId: string): boolean {
  while (leaf && leaf.id !== leafId) {
    if (leaf.type !== "usage" || leaf.kind !== "cache_warm" || !leaf.parentId) return false;
    leaf = manager.getEntry(leaf.parentId);
  }
  return leaf?.id === leafId;
}

// SessionManager.open can rewrite empty or legacy files. Load read-only, without
// blocking on the entire file or accepting a later run's branch as this one's.
export async function readSaved({ file, leafId, parent }: Omit<Saved, 'leafId'> & { leafId?: string }, signal: AbortSignal): Promise<HistoryAnchor> {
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
    if (tail.length) entries.push(JSON.parse(Buffer.concat(tail).toString()));
    const header = entries[0];
    if (header?.type === "session" && (!header.parentSession || header.parentSession === parent.getSessionFile()
      || header.parentSession === parent.getHeader()?.parentSession)) {
      const ids = new Set<string>();
      for (const entry of entries.slice(1)) {
        if (entry.type === 'session' || !entry.id || ids.has(entry.id) || (entry.parentId && !ids.has(entry.parentId)))
          throw Error('Broken child session chain.');
        ids.add(entry.id);
      }
      const history = captureHistory(SessionManager.inMemory(header.cwd, undefined, entries));
      if (history.leaf && (leafId === undefined || matchesSavedLeaf(history, leafId))) return history;
    }
  } catch { signal.throwIfAborted(); }
  throw new Error("Subagent history unavailable.");
}

const outputSchema = Type.Object({ path: Type.String(), count: Type.Integer() });
const format = `${transcriptDescription} The path expires when your run ends.`;
const discard = (dir: string) => rm(dir, { recursive: true, force: true });

// One lifetime per consuming run, including nested Code Mode calls.
export function historyFiles() {
  let controller = new AbortController();
  const files = new Set<ReturnType<typeof snapshot>>();

  async function snapshot(source: HistoryAnchor | Saved, signal: AbortSignal, live: boolean) {
    const { manager, leaf, session } = "file" in source ? await readSaved(source, signal) : source;
    const valid = () => manager.getSessionId() === session && (!leaf || manager.getEntry(leaf.id) === leaf);
    if (!valid()) throw new Error("History unavailable.");
    const branch = leaf ? manager.getBranch(leaf.id) : [];
    const edited = new Set<string>();
    for (const entry of branch) if (entry.type === "context_edit") edited.add(entry.targetId);
    const stats = { count: 0 };
    function* visible() {
      for (const entry of branch) if (!edited.has(entry.id)) yield entry;
    }

    const dir = await mkdtemp(join(tmpdir(), "pi-subagent-history-"));
    const path = join(dir, "history.jsonl");
    try {
      await writeFile(path, transcript(visible(), stats, signal), { flag: "wx", mode: 0o400, signal });
      signal.throwIfAborted();
      if (!valid()) throw new Error("History unavailable.");
      // Concurrent appends are fine, but not a branch switch or a new context edit.
      if (live) {
        let current = manager.getLeafEntry();
        while (current !== leaf) {
          if (!current || current.type === "context_edit") throw new Error("History changed. Retry.");
          current = current.parentId ? manager.getEntry(current.parentId) : undefined;
        }
      }
      return { dir, path, count: stats.count };
    } catch (error) {
      await discard(dir);
      throw error;
    }
  }

  async function result(anchor: HistoryAnchor | Saved, signal?: AbortSignal, live = false) {
    const active = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
    active.throwIfAborted();
    const file = snapshot(anchor, active, live);
    files.add(file);
    try {
      const { path, count } = await file;
      const structuredContent = { path, count };
      return { content: [{ type: "text" as const, text: JSON.stringify(structuredContent) }], details: {}, structuredContent };
    } catch (error) {
      files.delete(file);
      throw error;
    }
  }

  return {
    parentTool(anchor: HistoryAnchor): ToolDefinition {
      return defineTool({
        ...transcriptCard("Parent history"),
        name: "parent_history", label: "Parent history",
        description: `Snapshot of the parent conversation at the time of delegation. ${format}`,
        parameters: Type.Object({}), outputSchema,
        execute: (_call, _args, signal) => result(anchor, signal),
      });
    },
    subagentTool(resolve: ResolveAgent, nested = false): ToolDefinition {
      const ref = nested ? "ID" : "ID or handle";
      return defineTool({
        ...transcriptCard("Agent history"),
        name: "agent_history", label: "Subagent history",
        description: `Snapshot of a subagent’s conversation by ${ref}. ${format}`,
        parameters: Type.Object({ agent_id: Type.String({ description: `Subagent ${ref}.` }) }), outputSchema,
        async execute(_call, { agent_id }, signal, _update, ctx) {
          signal?.throwIfAborted();
          const manager = resolve(agent_id, ctx);
          if (!manager) throw new Error("Subagent history unavailable.");
          return result("getSessionId" in manager ? captureHistory(manager) : manager, signal, true);
        },
      });
    },
    async reset() {
      controller.abort();
      controller = new AbortController();
      const pending = Array.from(files, (file) => file.then(({ dir }) => discard(dir), () => {}));
      files.clear();
      await Promise.all(pending);
    },
  };
}
