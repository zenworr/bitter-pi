import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { cleanupSessionResources } from "@earendil-works/pi-ai";
import { AgentSession, SessionManager } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AgentManager } from "../../src/agents/agent-manager.ts";
import { AGENT_RECORD_ENTRY_TYPE } from "../../src/agents/agent-record-entry.ts";
import { runAgent } from "../../src/agents/agent-runner.ts";
import { registerAgents } from "../../src/agents/agent-types.ts";
import subagents from "../../src/agents/index.ts";
import type { AgentConfig } from "../../src/agents/types.ts";
import { ctx, type Hermetic, hermeticDir, makePi } from "./helpers/boot-extension.js";
import { registerFauxProvider } from "./helpers/pi-ai.js";

// Real SDK sessions and tool admission. Replace prompt(), not a single provider or history hook.
describe("delegation history", () => {
  let env: Hermetic;
  let fake: ReturnType<typeof registerFauxProvider>;
  let boot: ReturnType<typeof makePi>;
  let parent: SessionManager;
  let context: ReturnType<typeof ctx>;
  let manager: AgentManager;
  const agent: AgentConfig = {
    name: "helper", description: "helper", promptMode: "replace", systemPrompt: "helper",
    builtinToolNames: ["read"], extensions: false, skills: false, persistSession: false,
  };
  const user = (sm: SessionManager, content: string) => sm.appendMessage({ role: "user", content, timestamp: 1 });
  const history = async (agent_id: string) => {
    const result = await boot.tools.get("subagent_history_file").execute("test", { agent_id }, undefined, undefined, context);
    expect(JSON.parse(result.content[0].text)).toEqual(result.structuredContent);
    return result.structuredContent.path as string;
  };
  beforeEach(() => {
    env = hermeticDir({ settings: { outputTranscript: false } });
    boot = makePi();
    parent = SessionManager.inMemory(env.dir);
    fake = registerFauxProvider({ provider: "faux", models: [{ id: "faux-1", contextWindow: 200_000 }] });
    const model = fake.getModel();
    context = ctx({
      sessionManager: parent, isProjectTrusted: () => true, model,
      modelRegistry: {
        find: () => model, getAvailable: () => [model], getAll: () => [model], hasConfiguredAuth: () => true,
        isUsingOAuth: () => false, registerProvider: vi.fn(), unregisterProvider: vi.fn(),
        getApiKeyAndHeaders: async () => ({ apiKey: "faux", headers: {} }),
      },
    });
    vi.spyOn(AgentSession.prototype, "prompt").mockResolvedValue(undefined);
    manager = new AgentManager(undefined, 1);
    registerAgents(new Map([[agent.name, agent]]));
  });
  afterEach(async () => {
    await manager.dispose();
    await boot.lifecycle.get("session_shutdown")?.({ reason: "quit" }, context);
    vi.restoreAllMocks();
    fake.unregister();
    env.restore();
  });

  it("captures before queueing without scanning or inlining the branch; child cleanup also covers extensions:false", async () => {
    const first = user(parent, "common");
    user(parent, "dispatch");
    const scan = vi.spyOn(parent, "getBranch");
    let path = "";
    vi.mocked(AgentSession.prototype.prompt).mockImplementation(async function (this: AgentSession, task) {
      if (task === "hold") return;
      expect(task).toBe("task");
      expect(scan).not.toHaveBeenCalled();
      expect(this.getActiveToolNames()).toContain("parent_history_file");
      const tool = this.getToolDefinition("parent_history_file")!;
      const result = await tool.execute("test", {}, undefined, undefined, context);
      path = JSON.parse(result.content[0].text).path;
      const rows = readFileSync(path, "utf8").trim().split("\n").map(line => JSON.parse(line).text);
      expect(rows).toEqual(["common", "dispatch"]);
    });
    const options = { description: "test", isBackground: true };
    manager.spawn(boot.pi, context, agent.name, "hold", options);
    const id = manager.spawn(boot.pi, context, agent.name, "task", { ...options, inheritContext: true });
    expect(manager.getRecord(id)?.status).toBe("queued");
    parent.branch(first);
    user(parent, "other");
    await manager.waitForAll();
    expect(manager.getRecord(id)?.error).toBeUndefined();
    expect(path).not.toBe("");
    expect(existsSync(path)).toBe(false);
  });

  it.each([false, true])("admits only granted history, even with extensions:%s", async extensions => {
    user(parent, "parent text");
    registerAgents(new Map([[agent.name, { ...agent, extensions }]]));
    for (const opts of [{}, { inheritContext: true }, { inheritContext: true, isolated: true },
      { inheritContext: true, disallowedTools: ["parent_history_file"] }]) {
      const { session } = await runAgent(context, agent.name, "task", { ...opts, pi: boot.pi });
      try {
        expect(session.getActiveToolNames().includes("parent_history_file")).toBe(
          !!opts.inheritContext && !opts.isolated && !opts.disallowedTools);
        expect(session.getActiveToolNames()).not.toContain("subagent_history_file");
        const task = vi.mocked(session.prompt).mock.lastCall?.[0];
        if (opts.isolated) expect(task).toContain("parent text");
        else expect(task).toBe("task");
      } finally { session.dispose(); }
    }
  });

  it("a nested caller can read its own children but not siblings or the root", async () => {
    registerAgents(new Map([[agent.name, { ...agent, allowedSubagents: "all" }]]));
    const options = { description: "test" };
    const { record } = await manager.spawnAndWait(boot.pi, context, agent.name, "task", options);
    const nested = record.session!.getToolDefinition("subagent_history_file")!;
    expect(nested.description).toContain("expires");
    expect(JSON.stringify([nested.description, nested.promptSnippet, nested.parameters])).not.toContain("handle");
    const childCtx = { ...context, sessionManager: record.session!.sessionManager };
    const read = (agent_id: string) => nested.execute("test", { agent_id }, undefined, undefined, childCtx);
    const mine = await manager.spawnAndWait(boot.pi, childCtx, agent.name, "nested", { ...options, parentAgentId: record.id });
    const sibling = await manager.spawnAndWait(boot.pi, childCtx, agent.name, "nested", { ...options, parentAgentId: "another" });
    await expect(read(record.id)).rejects.toThrow("unavailable");
    await expect(read(sibling.id)).rejects.toThrow("unavailable");
    user(mine.record.session!.sessionManager, "mine");
    const result = await read(mine.id);
    const { path } = JSON.parse(result.content[0].text);
    expect(readFileSync(path, "utf8")).toContain("mine");
    record.session!.dispose();
    await vi.waitFor(() => expect(existsSync(path)).toBe(false));
  });

  it("scopes live IDs, handles and aliases to the dispatch branch", async () => {
    subagents(boot.pi);
    await boot.lifecycle.get("session_start")({}, context);
    const root = user(parent, "root");
    const dispatch = user(parent, "dispatch");
    vi.mocked(AgentSession.prototype.prompt).mockImplementation(async function (this: AgentSession, task) {
      user(this.sessionManager, task);
    });
    const result = await boot.tools.get("Agent").execute("start", {
      prompt: "live text", description: "test", subagent_type: "general-purpose", name: "review",
      run_in_background: false, inherit_context: true,
    }, undefined, undefined, context);
    const { id, handle, alias } = result.structuredContent;
    expect(alias).toBe("review");
    for (const ref of [id, handle, alias]) {
      const path = await history(ref);
      expect(readFileSync(path, "utf8")).toContain("live text");
      expect(readFileSync(path, "utf8")).not.toContain("dispatch");
    }
    parent.branch(root);
    await boot.lifecycle.get("session_tree")({}, context);
    await expect(history(alias)).rejects.toThrow("unavailable");
    await expect(history(id)).rejects.toThrow("unavailable");
    parent.branch(dispatch);
    const path = await history(id);
    await boot.lifecycle.get("session_shutdown")({ reason: "quit" }, context);
    boot.lifecycle.delete("session_shutdown");
    expect(existsSync(path)).toBe(false);
  });

  it.each(["running", "completed"])("does not export an unanchored %s record from an older branch", async status => {
    subagents(boot.pi);
    await boot.lifecycle.get("session_start")({}, context);
    const child = SessionManager.create(env.dir, env.dir);
    user(child, "first");
    const saved = { id: "old", type: "general-purpose", alias: "review", description: "test", status,
      startedAt: 1, sessionFile: child.getSessionFile(), result: "original result" };
    const checkpoint = parent.appendCustomEntry(AGENT_RECORD_ENTRY_TYPE, saved);
    user(parent, "other branch");
    const sessionLeaf = user(child, "later child message");
    parent.appendCustomEntry(AGENT_RECORD_ENTRY_TYPE, { ...saved, status: "completed", sessionLeaf });
    expect(readFileSync(await history("review"), "utf8")).toContain("later child message");
    parent.branch(checkpoint);
    await boot.lifecycle.get("session_tree")({}, context);
    await expect(history(saved.id)).rejects.toThrow("unavailable");
    await expect(history(saved.alias)).rejects.toThrow("unavailable");
    const result = await boot.tools.get("get_subagent_result").execute("read", { agent_id: saved.id }, undefined, undefined, context);
    expect(result.structuredContent).toMatchObject({ id: saved.id, result: saved.result, saved: true });
  });

  it("records the child leaf at checkpoint time, not just on completion", async () => {
    subagents(boot.pi);
    await boot.lifecycle.get("session_start")({}, context);
    vi.mocked(AgentSession.prototype.prompt).mockImplementation(async function (this: AgentSession, task) {
      user(this.sessionManager, task);
    });
    const spawned = await boot.tools.get("Agent").execute("start", {
      prompt: "checkpoint task", description: "test", subagent_type: "general-purpose", run_in_background: true,
    }, undefined, undefined, context);
    const { id } = spawned.structuredContent;
    await boot.tools.get("get_subagent_result").execute("read", { agent_id: id, wait: true }, undefined, undefined, context);
    const entries = boot.pi.appendEntry.mock.calls.filter(([kind]: string[]) => kind === AGENT_RECORD_ENTRY_TYPE)
      .map(([, data]: [string, { status: string; sessionLeaf?: string }]) => data);
    expect(entries).toMatchObject([
      { status: "running", sessionLeaf: expect.any(String) },
      { status: "completed", sessionLeaf: expect.any(String) },
    ]);
    expect(entries[0].sessionLeaf).not.toEqual(entries[1].sessionLeaf);
    parent.appendCustomEntry(AGENT_RECORD_ENTRY_TYPE, entries[0]);
    await boot.lifecycle.get("session_shutdown")({ reason: "reload" }, context);
    boot = makePi();
    subagents(boot.pi);
    await boot.lifecycle.get("session_start")({}, context);
    await expect(history(id)).rejects.toThrow("unavailable");
    parent.appendCustomEntry(AGENT_RECORD_ENTRY_TYPE, entries[1]);
    expect(readFileSync(await history(id), "utf8")).toContain("checkpoint task");
  });

  it("keeps the original grant on live resume and grants no parent branch on cold reopen", async () => {
    registerAgents(new Map([[agent.name, { ...agent, persistSession: true, sessionDir: env.dir }]]));
    user(parent, "original");
    const { record } = await manager.spawnAndWait(boot.pi, context, agent.name, "initial", {
      description: "test", inheritContext: true,
    });
    user(record.session!.sessionManager, "saved child");
    user(parent, "later");
    const granted = record.session!.getToolDefinition("parent_history_file")!;
    expect(granted.description).toContain("expires");
    const resumed = await manager.resume(record.id, "continue");
    expect(resumed?.session?.getToolDefinition("parent_history_file")).toBe(granted);
    const result = await granted.execute("read", {}, undefined, undefined, context);
    const text = readFileSync(JSON.parse(result.content[0].text).path, "utf8");
    expect(text).toContain("original");
    expect(text).not.toContain("later");
    const { session } = await runAgent(context, agent.name, "reopen", {
      pi: boot.pi, model: context.model, inheritContext: true, resumeSessionFile: record.sessionFile,
    });
    try {
      expect(session.getActiveToolNames()).not.toContain("parent_history_file");
      expect(vi.mocked(session.prompt).mock.lastCall?.[0]).toBe("reopen");
      expect(session.sessionManager.getSessionFile()).toBe(record.sessionFile);
    } finally { session.dispose(); }
  });

  it("streams saved Unicode rows across chunks and cancels in-flight reads on tree changes", async () => {
    subagents(boot.pi);
    await boot.lifecycle.get("session_start")({}, context);
    const child = SessionManager.create(env.dir, env.dir);
    const long = "漢字".repeat(150000);
    user(child, long);
    const sessionLeaf = user(child, "end");
    parent.appendCustomEntry(AGENT_RECORD_ENTRY_TYPE, {
      id: "test", type: "helper", status: "completed", startedAt: 1, sessionLeaf, sessionFile: child.getSessionFile(),
    });
    const cancelled = expect(history("test")).rejects.toMatchObject({ name: "AbortError" });
    await boot.lifecycle.get("session_tree")({}, context);
    await cancelled;
    const rows = readFileSync(await history("test"), "utf8").trim().split("\n").map(line => JSON.parse(line).text);
    expect(rows).toEqual([long, "end"]);
  });

  it("uses current-branch saved records, not paths or tombstones, and never rewrites the session", async () => {
    const root = user(parent, "root");
    subagents(boot.pi);
    await boot.lifecycle.get("session_start")({}, context);
    const child = SessionManager.create(env.dir, env.dir);
    const sessionLeaf = user(child, "saved text");
    const sessionFile = child.getSessionFile()!;
    const saved = { id: "a", type: "helper", alias: "Review", status: "completed", startedAt: 1, sessionFile, sessionLeaf };
    parent.appendCustomEntry(AGENT_RECORD_ENTRY_TYPE, saved);
    const path = await history("review");
    expect(readFileSync(path, "utf8")).toContain("saved text");
    await expect(history(sessionFile)).rejects.toThrow("unavailable");
    await boot.lifecycle.get("agent_end")();
    expect(existsSync(path)).toBe(false);
    const next = await history("a");
    parent.branch(root);
    await boot.lifecycle.get("session_tree")({}, context);
    expect(existsSync(next)).toBe(false);
    await expect(history("review")).rejects.toThrow("unavailable");
    parent.appendCustomEntry(AGENT_RECORD_ENTRY_TYPE, saved);
    const sdk = await history("a");
    cleanupSessionResources(parent.getSessionId());
    await vi.waitFor(() => expect(existsSync(sdk)).toBe(false));
    user(child, "resumed elsewhere");
    await expect(history("a")).rejects.toThrow("unavailable");
    writeFileSync(sessionFile, "");
    await expect(history("a")).rejects.toThrow("unavailable");
    expect(readFileSync(sessionFile, "utf8")).toBe("");
    const missing = join(env.dir, "does-not-exist");
    parent.appendCustomEntry(AGENT_RECORD_ENTRY_TYPE, { ...saved, sessionFile: missing });
    await expect(history("a")).rejects.toThrow(/^Subagent history unavailable\.$/);
    expect(existsSync(missing)).toBe(false);
  });
});
