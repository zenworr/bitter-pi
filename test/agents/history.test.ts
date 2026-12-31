import { existsSync, readFileSync } from 'node:fs';
import { fauxAssistantMessage, fauxToolCall } from '@earendil-works/pi-ai';
import { runAgent, runPrintMode, toolResults } from './helpers/print-mode-runner.ts';
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { type ExtensionAPI, SessionManager } from "@earendil-works/pi-coding-agent";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import type { Context, Job } from "../../src/agents/types.ts";
import * as transcripts from "../../src/shared/transcript.ts";
import { captureHistory, historyFiles, matchesSavedLeaf, readSaved } from "../../src/agents/history.ts";

const files = historyFiles();
afterEach(() => files.reset());

function user(sm: SessionManager, content: string) {
  return sm.appendMessage({ role: "user", timestamp: 1, content });
}

async function run(source: Parameters<typeof files.get>[0], signal?: AbortSignal, live = false) {
  const view = await files.get(source, signal, live);
  const raw = await readFile(view.path, "utf8");
  const rows = raw ? raw.trimEnd().split("\n").map(line => JSON.parse(line)) : [];
  expect(view.count).toBe(rows.length);
  return { ...view, raw, rows };
}

it('keeps an agent transcript available in a retried parent request until settlement', async () => {
  let id = '', path = '', evidence = '';
  const { parentSession } = await runPrintMode({ respond(ctx) {
    if (!id) return 'ready';
    const [exported] = toolResults(ctx, 'history');
    if (!exported) return fauxToolCall('history', { id });
    if (!path) {
      path = JSON.parse(exported).path;
      return fauxAssistantMessage('', { stopReason: 'error', errorMessage: '529 overloaded' });
    }
    if (existsSync(path)) evidence = readFileSync(path, 'utf8');
    return 'done';
  } });
  id = (await runAgent(parentSession, { subagent_type: 'general-purpose', prompt: 'child receipt', description: 'audit' })).id;
  const settings = parentSession.settingsManager;
  vi.spyOn(settings, 'getRetrySettings').mockReturnValue({ ...settings.getRetrySettings(), enabled: true, baseDelayMs: 1 });
  await parentSession.prompt('export');
  expect(evidence).toContain('child receipt');
  expect(existsSync(path)).toBe(false);
});

it("pins the dispatch branch in constant work, even across a queued start and /tree", async () => {
  const sm = SessionManager.inMemory();
  const read = vi.spyOn(sm, "getBranch");
  const root = user(sm, "root");
  user(sm, "task");
  const tool = captureHistory(sm);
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
  const tool = captureHistory(sm);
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
  const { rows, raw } = await run(captureHistory(sm));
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
  const long = "漢字\n".repeat(80000);
  user(sm, long);
  const first = run(captureHistory(sm), undefined, true);
  user(sm, "new");
  const [a,b]=await Promise.all([first, run(captureHistory(sm), undefined, true)]);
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
  const history = (leafId: string) => run({file,leafId,parent});
  return { file, child, parent, jsonl, history };
}

it('keeps unedited branch summaries before compaction in both live and saved transcripts', async () => {
  const { file, child, jsonl, history } = await savedChild();
  const base = user(child, 'base');
  user(child, 'another branch');
  const summary = child.branchWithSummary(base, 'branch evidence');
  const retained = user(child, 'retained');
  child.appendCompaction('compact', retained, 100);
  child.appendContextEdit(retained, null);
  await writeFile(file, jsonl());
  const live = await run(captureHistory(child));
  expect((await history(child.getLeafId()!)).rows).toEqual(live.rows);
  expect(live.rows.filter(row => row.role === 'branchSummary')).toMatchObject([{ id: summary, text: 'branch evidence' }]);
  expect(live.raw).not.toContain('another branch');
  expect(live.raw).not.toContain('retained');
});

it('recovers a saved leaf before a partial final write, but not a missing recorded entry', async () => {
  const { file, child, jsonl, history } = await savedChild();
  const leaf = user(child, 'saved');
  await expect(history(leaf)).rejects.toThrow('ENOENT');
  await writeFile(file, jsonl() + '\n{"type":"message"');
  expect((await history(leaf)).rows.map(row => row.text)).toEqual(['saved']);
  await expect(history('missing')).rejects.toThrow('unavailable');
});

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

it('can read a completed sibling leaf but cannot use it to recover an interrupted run', async () => {
  const { file } = await savedChild();
  const parent = SessionManager.create(dirname(file), dirname(file));
  const child = SessionManager.inMemory(dirname(file), { parentSession: parent.getSessionFile() });
  const root = user(child, 'base'), leafId = user(child, 'saved');
  child.branch(root);
  user(child, 'different');
  await writeFile(file, [child.getHeader(), ...child.getEntries()].map(e => JSON.stringify(e)).join('\n'));
  const source = { file, parent, leafId };
  expect((await run({ ...source, policy: 'completed' })).rows.map(row => row.text)).toEqual(['base', 'saved']);
  await expect(run({ ...source, policy: 'completed', leafId: 'missing' })).rejects.toThrow('unavailable');
  await expect(run({ ...source, policy: 'interrupted' })).rejects.toThrow('unavailable');
});

it("rejects stale live snapshots on branch change and edits", async () => {
  const sm = SessionManager.inMemory();
  const root = user(sm, "root");
  const live = () => run(captureHistory(sm), undefined, true);
  user(sm, "task");
  const switched = live();
  sm.branch(root);
  await expect(switched).rejects.toThrow("changed");
  const edited = live();
  sm.appendContextEdit(root, null);
  await expect(edited).rejects.toThrow("changed");
  expect((await live()).count).toBe(0);
});

it("aborts before lookup, during export and at reset without invalidating the next run", async () => {
  const sm = SessionManager.inMemory();
  await expect(run(captureHistory(sm),AbortSignal.abort())).rejects.toMatchObject({name:'AbortError'});
  user(sm,'task');
  const tool=captureHistory(sm);
  const controller = new AbortController();
  const cancelled = run(tool, controller.signal);
  controller.abort();
  await expect(cancelled).rejects.toMatchObject({ name: "AbortError" });
  const closing = expect(run(tool)).rejects.toMatchObject({ name: "AbortError" });
  await Promise.all([closing, files.reset()]);
  expect((await run(tool)).count).toBe(1);
});

it('shares a single export across neighboring acceptance records without sharing lifetimes or grants', async () => {
  const sm=SessionManager.inMemory();
  user(sm,'before');
  const first=captureHistory(sm);
  const readers=Array.from({length:32}, () => historyFiles());
  try {
    const paths=await Promise.all(readers.map(async r=>{
      sm.appendCustomEntry('subagents:record',{id:Math.random()});
      return (await r.get(captureHistory(sm))).path;
    }));
    const original=await run(first);
    const stats=await Promise.all(paths.map(p=>stat(p)));
    expect(new Set(stats.map(s=>s.ino)).size).toBe(1);
    expect(new Set(paths).size).toBe(readers.length);
    await readers[0].reset();
    await expect(stat(paths[0])).rejects.toMatchObject({code:'ENOENT'});
    user(sm,'after');
    expect(await readFile(paths[1],'utf8')).toBe(original.raw);
    expect((await run(captureHistory(sm))).count).toBe(2);
  } finally { await Promise.all(readers.map(r=>r.reset())); }
});

it('releases a cancelled reader without waiting for a shared export to finish', async () => {
  const sm = SessionManager.inMemory();
  user(sm, 'evidence');
  const pending = historyFiles();
  const writing = Promise.withResolvers<void>(), finish = Promise.withResolvers<void>();
  const transcript = transcripts.transcript;
  const spy = vi.spyOn(transcripts, 'transcript').mockImplementationOnce(async function* (...args) {
    writing.resolve();
    await finish.promise;
    yield* transcript(...args);
  });
  const source = captureHistory(sm);
  const survivor = run(source);
  const cancelled = expect(pending.get(source)).rejects.toMatchObject({name:'AbortError'});
  try {
    await writing.promise;
    await Promise.all([pending.reset(), cancelled]);
    expect(spy).toHaveBeenCalledTimes(1);
  } finally {
    finish.resolve();
    spy.mockRestore();
  }
  expect((await survivor).rows.map(r => r.text)).toEqual(['evidence']);
});

it('finds evicted deferred records and charges by their own anchors and flushes once on return', async () => {
  const { Agents } = await import('../../src/agents/agents.ts');
  const pi = { appendUsage: vi.fn(), appendEntry: vi.fn() };
  const app = new Agents(pi as unknown as ExtensionAPI);
  const away = (anchor: string) => ({ anchor, lineage: { away: true } }) as Job;
  app.jobs.set('visible', away('live'));
  app.records.save(away('deferred'), { id: 'old', type: 'worker', status: 'completed', description: 'done' });
  const charge = { provider: 'offline', model: 'test', note: 'worker', usage: {
    input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2,
    cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0, total: 3 },
  } };
  app.records.report(away('charge'), [charge]);
  expect(new Set(app.anchors())).toEqual(new Set(['live', 'deferred', 'charge']));
  const ctx = { sessionManager: SessionManager.inMemory() } as Context;
  const restore = (...ids: string[]) => app.records.restore(ctx, app.jobs, [], new Set(ids));
  restore('live');
  expect(pi.appendEntry).not.toHaveBeenCalled();
  expect(pi.appendUsage).not.toHaveBeenCalled();
  restore('deferred', 'charge');
  restore('deferred', 'charge');
  expect(pi.appendEntry).toHaveBeenCalledOnce();
  expect(pi.appendUsage).toHaveBeenCalledExactlyOnceWith({ kind: 'subagent', ...charge });
  expect([...app.anchors()]).toEqual(['live']);
});
