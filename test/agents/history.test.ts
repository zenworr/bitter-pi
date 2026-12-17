import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { type ExtensionToolContext, SessionManager, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { captureHistory, historyFiles, matchesSavedLeaf, readSaved } from "../../src/agents/history.ts";

const files = historyFiles();
const ctx = {} as ExtensionToolContext;
afterEach(() => files.reset());

function user(sm: SessionManager, content: string) {
  return sm.appendMessage({ role: "user", timestamp: 1, content });
}

async function run(tool: ToolDefinition, args = {}, signal?: AbortSignal) {
  const result = await tool.execute("call", args, signal, undefined, ctx);
  const view = result.structuredContent as { path: string; count: number };
  expect(tool.outputSchema).toMatchObject({ required: ["path", "count"] });
  expect(result.content).toEqual([{ type: "text", text: JSON.stringify(view) }]);
  const raw = await readFile(view.path, "utf8");
  const rows = raw ? raw.trimEnd().split("\n").map(line => JSON.parse(line)) : [];
  expect(view.count).toBe(rows.length);
  return { ...view, raw, rows };
}

it("pins the dispatch branch in constant work, even across a queued start and /tree", async () => {
  const sm = SessionManager.inMemory();
  const read = vi.spyOn(sm, "getBranch");
  const root = user(sm, "root");
  user(sm, "task");
  const tool = files.parentTool(captureHistory(sm));
  expect(read).not.toHaveBeenCalled();
  user(sm, "later");
  sm.branch(root);
  user(sm, "other branch");
  expect((await run(tool)).rows.map(r => r.text)).toEqual(["root", "task"]);
  sm.newSession();
  await expect(run(tool)).rejects.toThrow("unavailable");
});

it("does not reinterpret an empty dispatch branch as the current branch", async () => {
  const sm = SessionManager.inMemory();
  const tool = files.parentTool(captureHistory(sm));
  user(sm, "later");
  expect((await run(tool)).count).toBe(0);
});

it("keeps chronological public blocks, arguments, errors and compacted history only", async () => {
  const sm = SessionManager.inMemory();
  sm.appendMessage({ role: "system", content: "hidden", timestamp: 1 });
  const id = user(sm, "question");
  sm.appendContextEdit(user(sm, "hidden"), null);
  sm.appendContextEdit(user(sm, "hidden"), { content: "replacement" });
  sm.appendCompaction("hidden", id, 100, { metadata: "hidden" });
  sm.appendCustomMessageEntry("status", "hidden", false);
  sm.appendCustomMessageEntry("status", "shown", true, { private: "hidden" });
  const assistant = sm.appendMessage({
    role: "assistant", timestamp: 1, api: "openai-responses", provider: "openai", model: "hidden", stopReason: "toolUse",
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    content: [
      { type: "thinking", thinking: "hidden" },
      { type: "text", text: "before" },
      { type: "toolCall", name: "custom", namespace: "tools", id: "c", arguments: { nested: ["x"] }, thoughtSignature: "hidden" },
      { type: "text", text: "after" },
    ],
  });
  sm.appendMessage({ role: "toolResult", timestamp: 1, toolName: "custom", toolCallId: "c", isError: true,
    content: [{ type: "text", text: "failure" }], details: { metadata: "hidden" } });
  for (const excludeFromContext of [true, false]) {
    sm.appendMessage({ role: "bashExecution", command: "pwd", timestamp: 1, output: excludeFromContext ? "hidden" : "cwd",
      excludeFromContext, cancelled: false, truncated: false, exitCode: 0 });
  }
  const { rows, raw } = await run(files.parentTool(captureHistory(sm)));
  expect(raw).not.toContain("hidden");
  expect(rows).toMatchObject([
    { role: "user", id, text: "question", timestamp: sm.getEntry(id)?.timestamp },
    { role: "compaction", method: "text", tokensBefore: 100 },
    { role: "custom", text: "shown" },
    { role: "assistant", id: `${assistant}:2`, text: "before" },
    { role: "toolCall", id: `${assistant}:3`, tool: "custom", namespace: "tools", callId: "c", arguments: { nested: ["x"] } },
    { role: "assistant", id: `${assistant}:4`, text: "after" },
    { role: "toolResult", tool: "custom", callId: "c", error: true, text: "failure" },
    { role: "bashExecution", command: "pwd", text: "cwd", exitCode: 0 },
  ]);
});

it("resolves on demand in the caller's scope and takes independent live snapshots", async () => {
  const sm = SessionManager.inMemory();
  const resolve = vi.fn((id: string) => id === "@worker" ? sm : undefined);
  const tool = files.subagentTool(resolve);
  expect(resolve).not.toHaveBeenCalled();
  await expect(run(tool, { agent_id: "/not/an/agent" })).rejects.toThrow("unavailable");
  const long = "漢字\n".repeat(80000);
  user(sm, long);
  const args = { agent_id: "@worker" };
  const first = run(tool, args);
  user(sm, "new");
  const [a, b] = await Promise.all([first, run(tool, args)]);
  expect(resolve).toHaveBeenLastCalledWith("@worker", ctx);
  expect(a.rows.map(r => r.text)).toEqual([long]);
  expect(b.rows.map(r => r.text)).toEqual([long, "new"]);
  expect(dirname(a.path)).not.toBe(dirname(b.path));
  // Windows exposes the read-only attribute, not POSIX owner/group permissions.
  const mode = (await stat(a.path)).mode & 0o777;
  if (process.platform === "win32") expect(mode & 0o222).toBe(0);
  else {
    expect(mode).toBe(0o400);
    expect((await stat(dirname(a.path))).mode & 0o777).toBe(0o700);
  }
  await files.reset();
  for (const { path } of [a, b]) await expect(stat(dirname(path))).rejects.toMatchObject({ code: "ENOENT" });
});

async function savedChild() {
  const dir = await mkdtemp(join(tmpdir(), "saved-history-"));
  onTestFinished(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, "child.jsonl");
  const child = SessionManager.inMemory(), parent = SessionManager.inMemory();
  const jsonl = () => [child.getHeader(), ...child.getEntries()].map(entry => JSON.stringify(entry)).join("\n");
  const history = (leafId: string) => run(files.subagentTool(() => ({ file, leafId, parent })));
  return { file, child, parent, jsonl, history };
}

it("decodes saved UTF-8 across chunks and keeps the final unterminated row", async () => {
  const { file, child, jsonl, history } = await savedChild();
  // Three-byte characters span multiple 256 KiB reads and exceed the write buffer.
  const text = "漢".repeat(300000);
  user(child, "before");
  user(child, text);
  const leafId = user(child, "after");
  await writeFile(file, jsonl());
  expect((await history(leafId)).rows.map(r => r.text)).toEqual(["before", text, "after"]);
});

it("accepts only idle cache warm usage descending from the saved leaf and retains the actual tip", async () => {
  const { file, child, parent, jsonl, history } = await savedChild();
  const root = user(child, "root"), leafId = user(child, "saved");
  const usage = (kind = "cache_warm") => child.appendUsage(kind, "provider", "model", {
    input: 1, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 1,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  });
  usage();
  const tip = usage();
  await writeFile(file, jsonl() + "\n");
  expect((await history(leafId)).rows.map(r => r.text)).toEqual(["root", "saved"]);
  const loaded = await readSaved({ file, parent }, new AbortController().signal);
  expect(matchesSavedLeaf(loaded, leafId)).toBe(true);
  expect(loaded.leaf?.id).toBe(tip.id);
  await expect(history(root)).rejects.toThrow("unavailable");

  usage("subagent");
  usage();
  await writeFile(file, jsonl() + "\n");
  await expect(history(leafId)).rejects.toThrow("unavailable");
  child.branch(root);
  usage();
  await writeFile(file, jsonl() + "\n");
  await expect(history(leafId)).rejects.toThrow("unavailable");
});

it("rejects stale live snapshots on branch change and edits", async () => {
  const sm = SessionManager.inMemory();
  const root = user(sm, "root");
  const tool = files.subagentTool(() => sm);
  user(sm, "task");
  const switched = run(tool);
  sm.branch(root);
  await expect(switched).rejects.toThrow("changed");
  const edited = run(tool);
  sm.appendContextEdit(root, null);
  await expect(edited).rejects.toThrow("changed");
  expect((await run(tool)).count).toBe(0);
});

it("aborts before lookup, during export and at reset without invalidating the next run", async () => {
  const sm = SessionManager.inMemory();
  const resolve = vi.fn(() => sm);
  const tool = files.subagentTool(resolve);
  await expect(run(tool, {}, AbortSignal.abort())).rejects.toMatchObject({ name: "AbortError" });
  expect(resolve).not.toHaveBeenCalled();
  user(sm, "task");
  const controller = new AbortController();
  const cancelled = run(tool, {}, controller.signal);
  controller.abort();
  await expect(cancelled).rejects.toMatchObject({ name: "AbortError" });
  const closing = expect(run(tool)).rejects.toMatchObject({ name: "AbortError" });
  await Promise.all([closing, files.reset()]);
  expect((await run(tool)).count).toBe(1);
});
