/**
 * evicted-resume.test.ts — resuming an agent whose live record is gone.
 *
 * The manager evicts a finished record ten minutes after it settles, and a
 * reload or restart drops it at once, but the agent's conversation is still in
 * its saved pi session. `Agent({ resume })` reopens it from the session's
 * `subagents:record` entry, under the same id.
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentSession } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../src/agents/agent-runner.ts", async () => {
  const actual = await vi.importActual<typeof import("../../src/agents/agent-runner.ts")>("../../src/agents/agent-runner.ts");
  return { ...actual, runAgent: vi.fn(), resumeAgent: vi.fn() };
});

import { AgentManager } from "../../src/agents/agent-manager.ts";
import { agentRecordEntryData, worktreeLost } from "../../src/agents/agent-record-entry.ts";
import { runAgent } from "../../src/agents/agent-runner.ts";
import { getAgentConfig } from "../../src/agents/agent-types.ts";
import subagentsExtension from "../../src/agents/index.ts";
import { resumeModelError } from "../../src/agents/model-scope.ts";
import type { AgentRecord } from "../../src/agents/types.ts";
import { ctx, type Hermetic, hermeticDir, makePi, textOf } from "./helpers/boot-extension.js";

const MANAGER_KEY = Symbol.for("pi-subagents:manager");

let hermetic: Hermetic | undefined;
/** The most recently booted extension, so teardown runs even when a test throws. */
let booted: Map<string, any> | undefined;
let sessionDir: string;
/** The child's saved pi session — a real file, since a reopen checks it exists. */
let sessionFile: string;

beforeEach(() => {
  // No transcripts: they would stream from the stub session's events.
  hermetic = hermeticDir({ settings: { outputTranscript: false } });
  sessionDir = mkdtempSync(join(tmpdir(), "pi-evicted-resume-"));
  sessionFile = join(sessionDir, "child.jsonl");
  writeFileSync(sessionFile, "");
  vi.mocked(runAgent).mockReset();
});

afterEach(async () => {
  vi.useRealTimers();
  await booted?.get("session_shutdown")?.();
  delete (globalThis as any)[MANAGER_KEY];
  booted = undefined;
  hermetic?.restore();
  hermetic = undefined;
  rmSync(sessionDir, { recursive: true, force: true });
});

/** A finished run whose session was saved to `file` (or kept in memory, for undefined). */
function settleWith(text: string, file: string | undefined) {
  vi.mocked(runAgent).mockImplementation(async (_ctx, _type, _prompt, options: any) => {
    const session = {
      dispose: vi.fn(),
      messages: [],
      subscribe: vi.fn(() => () => {}),
      sessionManager: { getSessionFile: () => file },
    } as any;
    options.onSessionCreated?.(session);
    return { responseText: text, session, aborted: false, steered: false };
  });
}

/** Boot the extension with `appendEntry` landing on `branch`, as pi's session does. */
function boot(branch: any[]) {
  const { pi, tools, lifecycle } = makePi();
  pi.appendEntry = vi.fn((customType: string, data: unknown) => branch.push({ type: "custom", customType, data }));
  subagentsExtension(pi);
  booted = lifecycle;
  const context = ctx({ sessionManager: { getSessionId: vi.fn(() => "s1"), getBranch: vi.fn(() => branch) } });
  const agent = (params: Record<string, unknown>) =>
    tools.get("Agent").execute("tc", { description: "Review the change", subagent_type: "Explore", ...params }, undefined, undefined, context);
  return { agent, lifecycle, context, manager: (globalThis as any)[MANAGER_KEY] };
}

/**
 * Run an agent to completion in one activation, shut it down, and return its
 * id. `inMemory` keeps its session off disk, as `rememberAgents: false` does.
 */
async function finishedAgent(branch: any[], { inMemory = false } = {}): Promise<string> {
  settleWith("FIRST-RUN", inMemory ? undefined : sessionFile);
  const { agent, lifecycle } = boot(branch);
  const res = await agent({ prompt: "Review the change.", run_in_background: false });
  await lifecycle.get("session_shutdown")?.();
  delete (globalThis as any)[MANAGER_KEY];
  booted = undefined;
  return (res as any).details.agentId;
}

describe("Agent({ resume }) once the live record is gone", () => {
  it("reopens the saved session after a reload, under the same id", async () => {
    const branch: any[] = [];
    const id = await finishedAgent(branch);

    settleWith("RESUMED-RUN", sessionFile);
    const { agent } = boot(branch);
    const res = await agent({ prompt: "Now check the tests.", resume: id, run_in_background: false });

    const [, type, prompt, options] = vi.mocked(runAgent).mock.lastCall!;
    expect(type).toBe("Explore");
    expect(prompt).toBe("Now check the tests.");
    expect(options.resumeSessionFile).toBe(sessionFile);
    expect(options.agentId).toBe(id);
    expect((res as any).details.agentId).toBe(id);
    expect(textOf(res)).toContain("RESUMED-RUN");
  });

  it("reopens by handle after a reload", async () => {
    const branch: any[] = [];
    const id = await finishedAgent(branch);

    settleWith("RESUMED-RUN", sessionFile);
    const { agent } = boot(branch);
    const res = await agent({ prompt: "Now check the tests.", resume: "explore", run_in_background: false });

    expect(vi.mocked(runAgent).mock.lastCall![3]).toMatchObject({ resumeSessionFile: sessionFile, agentId: id });
    expect((res as any).details.agentId).toBe(id);
    expect(textOf(res)).toContain("RESUMED-RUN");
  });

  it("reopens by handle an agent the ten-minute cleanup evicted in this activation", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "Date"] });
    const branch: any[] = [];
    settleWith("FIRST-RUN", sessionFile);
    const { agent, manager } = boot(branch);
    const id = (await agent({ prompt: "Review the change.", name: "reviewer", run_in_background: false }) as any).details.agentId;

    vi.advanceTimersByTime(11 * 60_000);
    expect(manager.getRecord(id)).toBeUndefined();

    settleWith("RESUMED-RUN", sessionFile);
    const res = await agent({ prompt: "Continue.", resume: "reviewer", run_in_background: false });

    expect(vi.mocked(runAgent).mock.lastCall![3]).toMatchObject({ resumeSessionFile: sessionFile, agentId: id });
    expect(textOf(res)).toContain("RESUMED-RUN");
  });

  it("keeps a saved agent's handle after a reload, so a new agent cannot take it", async () => {
    const branch: any[] = [];
    const oldId = await finishedAgent(branch);

    settleWith("SECOND-AGENT", sessionFile);
    const { agent, lifecycle, context, manager } = boot(branch);
    await lifecycle.get("session_start")?.({}, context);
    const freshId = (await agent({ prompt: "Review again.", run_in_background: false }) as any).details.agentId;
    expect(manager.getRecord(freshId).handle).toBe("explore-2");

    settleWith("RESUMED-RUN", sessionFile);
    const res = await agent({ prompt: "Continue.", resume: "explore", run_in_background: false });

    expect((res as any).details.agentId).toBe(oldId);
    expect(vi.mocked(runAgent).mock.lastCall![3]).toMatchObject({ resumeSessionFile: sessionFile, agentId: oldId });
  });

  it("does not hold the handle of a saved agent whose session file is gone", async () => {
    const branch: any[] = [];
    await finishedAgent(branch);
    rmSync(sessionFile);

    settleWith("SECOND-AGENT", undefined);
    const { agent, lifecycle, context, manager } = boot(branch);
    await lifecycle.get("session_start")?.({}, context);
    const freshId = (await agent({ prompt: "Review again.", run_in_background: false }) as any).details.agentId;

    expect(manager.getRecord(freshId).handle).toBe("explore");
  });

  it("follows /tree: a name resumes the agent the current branch saved, and stays taken there", async () => {
    const branchA: any[] = [];
    await finishedAgent(branchA);
    // Branch B saved another agent, under a name of its own.
    sessionFile = join(sessionDir, "child-b.jsonl");
    writeFileSync(sessionFile, "");
    const branchB: any[] = [];
    settleWith("FIRST-RUN", sessionFile);
    const earlier = boot(branchB);
    const idB = (await earlier.agent({ prompt: "Review the change.", name: "rev-b", run_in_background: false }) as any).details.agentId;
    await earlier.lifecycle.get("session_shutdown")?.();
    delete (globalThis as any)[MANAGER_KEY];

    // The session starts on branch A, then /tree moves it to branch B.
    const current = [...branchA];
    const { agent, lifecycle, context, manager } = boot(current);
    await lifecycle.get("session_start")?.({}, context);
    current.splice(0, current.length, ...branchB);
    await lifecycle.get("session_tree")?.({}, context);

    settleWith("THIRD-AGENT", undefined);
    const freshId = (await agent({ prompt: "Review again.", name: "rev-b", subagent_type: "Plan", run_in_background: false }) as any).details.agentId;
    expect(manager.getRecord(freshId).alias).toBe("rev-b-2");

    settleWith("RESUMED-RUN", sessionFile);
    const res = await agent({ prompt: "Continue.", resume: "rev-b", run_in_background: false });
    expect((res as any).details.agentId).toBe(idB);
  });

  it("frees the handle of an evicted agent once its resume is refused for good", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "Date"] });
    const branch: any[] = [];
    settleWith("FIRST-RUN", sessionFile);
    const { agent, manager } = boot(branch);
    const id = (await agent({ prompt: "Review the change.", run_in_background: false }) as any).details.agentId;
    vi.advanceTimersByTime(11 * 60_000);
    rmSync(sessionFile);

    const refused = await agent({ prompt: "Continue.", resume: id, run_in_background: false });
    expect(textOf(refused)).toContain("cannot be resumed");

    settleWith("SECOND-AGENT", undefined);
    const freshId = (await agent({ prompt: "Review again.", run_in_background: false }) as any).details.agentId;
    expect(manager.getRecord(freshId).handle).toBe("explore");
  });

  it("reopens in the background and reports the same id", async () => {
    const branch: any[] = [];
    const id = await finishedAgent(branch);

    settleWith("RESUMED-RUN", sessionFile);
    const { agent } = boot(branch);
    const res = await agent({ prompt: "Continue.", resume: id, run_in_background: true });

    expect(textOf(res)).toMatch(/resumed.*background/i);
    expect(res.structuredContent).toMatchObject({ id });
    expect(textOf(res)).toContain(`Agent ID: ${id}`);
    expect(vi.mocked(runAgent).mock.lastCall![3].resumeSessionFile).toBe(sessionFile);
  });

  it("reopens an agent the ten-minute cleanup evicted in this activation", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "Date"] });
    const branch: any[] = [];
    settleWith("FIRST-RUN", sessionFile);
    const { agent, manager } = boot(branch);
    const id = (await agent({ prompt: "Review the change.", run_in_background: false }) as any).details.agentId;

    vi.advanceTimersByTime(11 * 60_000);
    expect(manager.getRecord(id)).toBeUndefined();

    settleWith("RESUMED-RUN", sessionFile);
    const res = await agent({ prompt: "Continue.", resume: id, run_in_background: false });

    expect(vi.mocked(runAgent).mock.lastCall![3].resumeSessionFile).toBe(sessionFile);
    expect((res as any).details.agentId).toBe(id);
  });

  it("appends to the agent's transcript instead of starting it over", async () => {
    writeFileSync(join(hermetic!.dir, ".pi", "subagents.json"), JSON.stringify({ outputTranscript: true }));
    const branch: any[] = [];
    settleWith("FIRST-RUN", sessionFile);
    const first = boot(branch);
    const res = await first.agent({ prompt: "Review the change.", run_in_background: false });
    const id = (res as any).details.agentId;
    const transcript = first.manager.getRecord(id).outputFile;
    await first.lifecycle.get("session_shutdown")?.();
    delete (globalThis as any)[MANAGER_KEY];

    settleWith("RESUMED-RUN", sessionFile);
    const { agent } = boot(branch);
    await agent({ prompt: "Continue.", resume: id, run_in_background: false });

    expect(readFileSync(transcript, "utf-8")).toContain("Review the change.");
  });

  it("gives the reopened agent a fresh handle when a live agent took its old one", async () => {
    const branch: any[] = [];
    const id = await finishedAgent(branch);

    settleWith("OTHER", undefined);
    const { agent, manager } = boot(branch);
    const other = (await agent({ prompt: "Something else.", run_in_background: false }) as any).details.agentId;
    expect(manager.getRecord(other).handle).toBe("explore");

    settleWith("RESUMED-RUN", sessionFile);
    await agent({ prompt: "Continue.", resume: id, run_in_background: false });

    expect(manager.getRecord(id).handle).not.toBe("explore");
  });

  it("retries immediately after a post-bind model mismatch without losing the saved result", async () => {
    const branch: unknown[] = [];
    const id = await finishedAgent(branch);
    const saved = branch.slice();
    const { agent } = boot(branch);
    const session = { dispose: vi.fn() } as unknown as AgentSession;
    const failure = 'Agent not started: session did not select "pB/model-b".';
    vi.mocked(runAgent).mockResolvedValueOnce({ responseText: "", session, aborted: false, steered: false, unboundSession: true, failure });
    const resume = () => agent({ prompt: "Continue.", resume: id, run_in_background: false });

    expect(textOf(await resume())).toContain(failure);
    expect(session.dispose).toHaveBeenCalledOnce();
    expect(branch).toEqual(saved);
    settleWith("RESUMED-RUN", sessionFile);
    expect(textOf(await resume())).toContain("RESUMED-RUN");
    expect(vi.mocked(runAgent).mock.lastCall![3]).toMatchObject({ agentId: id, resumeSessionFile: sessionFile });
  });

  it("stays resumable after a reopen that failed before its session existed", async () => {
    const branch: any[] = [];
    const id = await finishedAgent(branch);

    // The reopen dies before pi hands back a session, so the run never learns
    // which file it was continuing. Its saved record must still name one.
    vi.mocked(runAgent).mockRejectedValueOnce(new Error("provider unavailable"));
    const second = boot(branch);
    await second.agent({ prompt: "Continue.", resume: id, run_in_background: false });
    await second.lifecycle.get("session_shutdown")?.();
    delete (globalThis as any)[MANAGER_KEY];

    settleWith("RESUMED-RUN", sessionFile);
    const { agent } = boot(branch);
    const res = await agent({ prompt: "Try again.", resume: id, run_in_background: false });

    expect(vi.mocked(runAgent).mock.lastCall![3].resumeSessionFile).toBe(sessionFile);
    expect(textOf(res)).toContain("RESUMED-RUN");
  });

  it("refuses, starting nothing, when the saved session file is gone", async () => {
    const branch: any[] = [];
    const id = await finishedAgent(branch);
    rmSync(sessionFile);

    const { agent } = boot(branch);
    const res = await agent({ prompt: "Continue.", resume: id });

    expect(textOf(res)).toBe(`Agent "${id}" cannot be resumed — its session is gone.`);
    expect(runAgent).toHaveBeenCalledTimes(1);
  });

  it("refuses, starting nothing, when the agent kept no saved session", async () => {
    const branch: any[] = [];
    const id = await finishedAgent(branch, { inMemory: true });

    const { agent } = boot(branch);
    const res = await agent({ prompt: "Continue.", resume: id });

    expect(textOf(res)).toContain(`Agent "${id}" cannot be resumed — its conversation was not saved`);
    expect(runAgent).toHaveBeenCalledTimes(1);
  });

  it("refuses, starting nothing, when the agent's work lived in a worktree that is gone", async () => {
    const branch: any[] = [];
    const id = await finishedAgent(branch);
    branch.at(-1).data.worktreeLost = true;

    const { agent } = boot(branch);
    const res = await agent({ prompt: "Continue.", resume: id });

    expect(textOf(res)).toBe(`Agent "${id}" cannot be resumed — its worktree no longer exists.`);
    expect(runAgent).toHaveBeenCalledTimes(1);
  });

  it("still reports an id with no saved record as not found", async () => {
    const branch: any[] = [];
    await finishedAgent(branch);

    const { agent } = boot(branch);
    const res = await agent({ prompt: "Continue.", resume: "3f1320a7-74ec-422" });

    expect(textOf(res)).toContain("Agent not found");
    expect(runAgent).toHaveBeenCalledTimes(1);
  });
});

describe("Agent({ resume }) of an evicted agent keeps its own model and thinking (#462)", () => {
  const modelA = { provider: "pA", id: "model-a", name: "Model A" };
  const modelB = { provider: "pB", id: "model-b", name: "Model B" };
  const registry = {
    find: (provider: string, id: string) => [modelA, modelB].find(m => m.provider === provider && m.id === id),
    getAll: () => [modelA, modelB],
    getAvailable: () => [modelA, modelB],
  };

  /** A finished run reporting an effective model and thinking level on its session. */
  function settleWithSession(text: string, file: string, model: unknown, thinkingLevel: string) {
    vi.mocked(runAgent).mockImplementation(async (_ctx, _type, _prompt, options: any) => {
      const session = {
        dispose: vi.fn(),
        messages: [],
        subscribe: vi.fn(() => () => {}),
        sessionManager: { getSessionFile: () => file },
        model,
        thinkingLevel,
      } as any;
      options.onSessionCreated?.(session);
      return { responseText: text, session, aborted: false, steered: false };
    });
  }

  /** Boot the extension with the parent session on `parentModel` / `parentThinking`. */
  function bootWith(branch: any[], parentModel: unknown, parentThinking: string) {
    const { pi, tools, lifecycle } = makePi();
    pi.appendEntry = vi.fn((customType: string, data: unknown) => branch.push({ type: "custom", customType, data }));
    subagentsExtension(pi);
    booted = lifecycle;
    const context = ctx({
      model: parentModel,
      modelRegistry: registry,
      thinkingLevel: parentThinking,
      sessionManager: { getSessionId: vi.fn(() => "s1"), getBranch: vi.fn(() => branch) },
    });
    const agent = (params: Record<string, unknown>) =>
      tools.get("Agent").execute("tc", { description: "Review the change", subagent_type: "Explore", ...params }, undefined, undefined, context);
    return { agent, lifecycle, context };
  }

  /**
   * Run an agent on model B / high while the parent is on A / medium, then shut
   * down so the next activation finds only its saved record. Returns its id.
   */
  async function ranOnB(branch: any[], params: Record<string, unknown> = { model: "pB/model-b", thinking: "high" }): Promise<string> {
    settleWithSession("FIRST-RUN", sessionFile, modelB, "high");
    const first = bootWith(branch, modelA, "medium");
    const res = await first.agent({ prompt: "Review the change.", run_in_background: false, ...params });
    await first.lifecycle.get("session_shutdown")?.();
    delete (globalThis as any)[MANAGER_KEY];
    booted = undefined;
    return (res as any).details.agentId;
  }

  // runAgent is mocked here, so what is asserted is the hand-off: the reopen
  // passes no model or level, which is what lets runAgent leave both to the
  // reopened session (see agent-runner.test.ts), where pi restores B / high.

  it.each(["Agent", "mention"])("retries a refused disk reopen via %s immediately after a profile edit", async via => {
    const dir = join(hermetic!.dir, ".pi", "agents");
    writeFileSync(join(hermetic!.dir, ".pi", "subagents.json"), JSON.stringify({ agentMentions: "direct", outputTranscript: false }));
    mkdirSync(dir, { recursive: true });
    const profile = (model: string) => writeFileSync(join(dir, "audit.md"), `---\ndescription: Audit\nmodel: [${model}]\n---\nReview.`);
    profile("pB/model-b");
    const branch: unknown[] = [];
    const id = await ranOnB(branch, { subagent_type: "audit" });
    const saved = branch.slice();
    profile("pA/model-a");
    const { agent, lifecycle, context } = bootWith(branch, modelA, "medium");
    await lifecycle.get("session_start")({}, context);
    const manager = Reflect.get(globalThis, MANAGER_KEY);
    settleWithSession("RESUMED-RUN", sessionFile, modelB, "high");
    const settle = vi.mocked(runAgent).getMockImplementation()!;
    vi.mocked(runAgent).mockImplementation(async (ctx, type, prompt, options) => {
      const error = resumeModelError(ctx, getAgentConfig(type), modelB);
      if (error) throw new Error(error);
      return settle(ctx, type, prompt, options);
    });
    const retry = () => via === "Agent"
      ? agent({ prompt: "Continue.", resume: id, run_in_background: false })
      : lifecycle.get("input")({ source: "interactive", text: "@audit continue" }, context);

    const refused = await retry();
    await manager.waitForAll();
    if (via === "Agent") expect(textOf(refused)).toContain("Model not allowed");
    expect.soft(manager.getRecord(id)).toBeUndefined();
    expect.soft(branch).toEqual(saved);
    profile("pB/model-b");
    await retry();
    await manager.waitForAll();
    expect.soft(manager.getRecord(id)?.result).toBe("RESUMED-RUN");
    expect(vi.mocked(runAgent).mock.lastCall![3]).toMatchObject({ agentId: id, resumeSessionFile: sessionFile });
  });

  it("passes neither the parent's model nor its thinking level to the reopen", async () => {
    const branch: any[] = [];
    const id = await ranOnB(branch);

    settleWithSession("RESUMED-RUN", sessionFile, modelB, "high");
    const { agent } = bootWith(branch, modelA, "medium");
    const res = await agent({ prompt: "Now check the tests.", resume: id, run_in_background: false });

    const options = vi.mocked(runAgent).mock.lastCall![3] as any;
    expect(options.resumeSessionFile).toBe(sessionFile);
    expect(options.model).toBeUndefined();
    expect(options.thinkingLevel).toBeUndefined();
    // Once the session reports, the result names the model the run used.
    expect((res as any).details.modelName).toBe("model b");
  });

  it("passes neither on a background reopen either", async () => {
    const branch: any[] = [];
    const id = await ranOnB(branch);

    settleWithSession("RESUMED-RUN", sessionFile, modelB, "high");
    const { agent } = bootWith(branch, modelA, "medium");
    await agent({ prompt: "Continue.", resume: id, run_in_background: true });

    const options = vi.mocked(runAgent).mock.lastCall![3] as any;
    expect(options.resumeSessionFile).toBe(sessionFile);
    expect(options.model).toBeUndefined();
    expect(options.thinkingLevel).toBeUndefined();
  });

  it("does not apply a model or thinking level passed with the resume", async () => {
    const branch: any[] = [];
    const id = await ranOnB(branch);

    settleWithSession("RESUMED-RUN", sessionFile, modelB, "high");
    const { agent } = bootWith(branch, modelA, "medium");
    await agent({ prompt: "Continue.", resume: id, model: "pA/model-a", thinking: "low", run_in_background: false });

    const options = vi.mocked(runAgent).mock.lastCall![3] as any;
    expect(options.model).toBeUndefined();
    expect(options.thinkingLevel).toBeUndefined();
  });

  it("does not apply the agent file's model or thinking level to the reopen", async () => {
    // A live resume keeps its session's model whatever the file now says; a
    // reopen must too, or a file edited since the run would switch it.
    const agentsDir = join(hermetic!.dir, ".pi", "agents");
    mkdirSync(agentsDir, { recursive: true });
    writeFileSync(join(agentsDir, "pinned.md"), "---\ndescription: Pinned\nmodel: pA/model-a\nthinking: low\n---\nYou are pinned.\n");
    const branch: any[] = [];
    const id = await ranOnB(branch, { subagent_type: "pinned" });

    settleWithSession("RESUMED-RUN", sessionFile, modelB, "high");
    const { agent } = bootWith(branch, modelA, "medium");
    await agent({ prompt: "Continue.", resume: id, run_in_background: false });

    const options = vi.mocked(runAgent).mock.lastCall![3] as any;
    expect(vi.mocked(runAgent).mock.lastCall![1]).toBe("pinned");
    expect(options.model).toBeUndefined();
    expect(options.thinkingLevel).toBeUndefined();
  });
});

describe("worktreeLost", () => {
  const wt = { path: "/wt/a", branch: "pi-agent-a", baseSha: "abc", workPath: "/wt/a" };

  it("is set only when a worktree held the agent's work", () => {
    expect(worktreeLost({})).toBe(false);
    expect(worktreeLost({ worktree: wt, worktreeResult: { hasChanges: false } })).toBe(false);
    expect(worktreeLost({ worktree: wt, worktreeResult: { hasChanges: true, branch: "pi-agent-a" } })).toBe(true);
    // Failed before cleanup reported anything: its edits may be anywhere.
    expect(worktreeLost({ worktree: wt })).toBe(true);
  });

  it("is saved in the record entry only when set", () => {
    const base = { id: "a", type: "Explore", description: "d", status: "completed", startedAt: 0 } as AgentRecord;
    expect(agentRecordEntryData(base)).not.toHaveProperty("worktreeLost", expect.anything());
    expect(agentRecordEntryData({ ...base, worktree: wt, worktreeResult: { hasChanges: true } }).worktreeLost).toBe(true);
  });
});

describe("reclaiming an id", () => {
  it("refuses an id that is still live, rather than replacing its record", async () => {
    settleWith("FIRST-RUN", sessionFile);
    const manager = new AgentManager();
    const { id } = await manager.spawnAndWait({} as any, ctx(), "general-purpose", "go", { description: "first" });

    expect(() =>
      manager.spawn({} as any, ctx(), "general-purpose", "again", { description: "second", reclaim: { id }, resumeSessionFile: sessionFile }),
    ).toThrow(id);
    expect(manager.getRecord(id)?.description).toBe("first");
    manager.dispose();
  });
});
