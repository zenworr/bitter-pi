/**
 * When completion notifications reach the parent, through the real extension:
 * held while the parent runs and sent at its turn's end, as in Claude Code, and
 * — in `group` join mode — batched by the turn that spawned them.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import type * as AgentRunnerModule from "../../src/agents/agent-runner.ts";
import type * as WorktreeModule from "../../src/agents/worktree.ts";

vi.mock("../../src/agents/agent-runner.ts", async () => {
  const actual = await vi.importActual<typeof AgentRunnerModule>("../../src/agents/agent-runner.ts");
  return { ...actual, runAgent: vi.fn(), resumeAgent: vi.fn() };
});

vi.mock("../../src/agents/worktree.ts", async () => {
  const actual = await vi.importActual<typeof WorktreeModule>("../../src/agents/worktree.ts");
  return {
    ...actual,
    createWorktree: vi.fn(),
    cleanupWorktree: vi.fn(async () => ({ hasChanges: false })),
    isWorktreeIsolationEnabled: vi.fn(() => true),
  };
});

import { resumeAgent, runAgent } from "../../src/agents/agent-runner.ts";
import subagentsExtension from "../../src/agents/index.ts";
import { cleanupWorktree, createWorktree } from "../../src/agents/worktree.ts";
import { type BootedPi, ctx, type Hermetic, hermeticDir, makePi } from "./helpers/boot-extension.js";

const MANAGER_KEY = Symbol.for("pi-subagents:manager");

let booted: BootedPi | undefined;
let hermetic: Hermetic | undefined;

afterEach(async () => {
  await booted?.lifecycle.get("session_shutdown")?.();
  delete (globalThis as any)[MANAGER_KEY];
  booted = undefined;
  hermetic?.restore();
  hermetic = undefined;
  vi.mocked(runAgent).mockReset();
  vi.mocked(resumeAgent).mockReset();
  vi.mocked(createWorktree).mockReset();
  vi.useRealTimers();
});

/** Boot the extension with a parent whose run state the test controls. */
async function boot(settings: Record<string, unknown> = {}) {
  hermetic = hermeticDir({ settings });
  booted = makePi();
  subagentsExtension(booted.pi);
  const parent = { running: true };
  const signal = new AbortController().signal;
  const parentCtx = ctx();
  Object.defineProperty(parentCtx, "signal", { get: () => (parent.running ? signal : undefined) });
  await booted.lifecycle.get("session_start")({ type: "session_start" }, parentCtx);
  return { ...booted, parent, parentCtx };
}

/** Runs that settle only when `settle(description)` is called. */
function controllableRuns() {
  const finishers = new Map<string, () => void>();
  vi.mocked(runAgent).mockImplementation((_c: any, _t: any, prompt: any) =>
    new Promise<any>(resolve => {
      finishers.set(prompt, () => resolve({
        responseText: `${prompt} done`, session: { dispose: vi.fn(), messages: [] }, aborted: false, steered: false,
      }));
    }) as any,
  );
  vi.mocked(resumeAgent).mockImplementation((_s: any, prompt: string) =>
    new Promise(resolve => { finishers.set(prompt, () => resolve({ text: `${prompt} done` })); }),
  );
  return { settle: (prompt: string) => finishers.get(prompt)!() };
}

const spawn = (b: BootedPi, parentCtx: any, prompt: string, extra: Record<string, unknown> = {}) =>
  b.tools.get("Agent").execute(
    `call-${prompt}`,
    { prompt, description: prompt, subagent_type: "general-purpose", run_in_background: true, ...extra },
    undefined, undefined, parentCtx,
  );

const agentIdOf = (result: any): string => /Agent ID: (\S+)/.exec(result.content[0].text)![1];

const turnEnd = (b: BootedPi, stopReason = "toolUse") =>
  b.lifecycle.get("turn_end")?.({ type: "turn_end", message: { role: "assistant", stopReason } });

const sentContents = (b: BootedPi): string[] => b.pi.sendMessage.mock.calls.map((c: any[]) => c[0].content);

describe("completion ownership across /tree", () => {
  async function tree(settings: Record<string, unknown> = {}) {
    const b = await boot(settings);
    let leaf = "alpha";
    const entries = [
      { id: "pivot", parentId: null }, { id: "alpha", parentId: "pivot" },
      { id: "later", parentId: "alpha" }, { id: "beta", parentId: "pivot" },
    ];
    Object.assign(b.parentCtx.sessionManager, {
      getLeafId: () => leaf,
      getEntry: (id: string) => entries.find(e => e.id === id),
      getBranch: () => entries.filter(e => e.id === "pivot" || e.id === leaf || (leaf === "later" && e.id === "alpha")),
    });
    const go = (id: string) => {
      leaf = id;
      b.lifecycle.get("session_tree")({}, b.parentCtx);
    };
    // A background resume also saves a running checkpoint for lost-work recovery.
    // Count only completions here, but never hide a checkpoint carrying a result.
    const saved = () => b.pi.appendEntry.mock.calls
      .filter(([kind, data]: [string, { status: string; result?: string }]) =>
        kind === "subagents:record" && (data.status !== "running" || data.result !== undefined))
      .map(([, data]: [string, { result?: string }]) => data.result);
    const [, list] = b.pi.events.on.mock.calls.find(([channel]: string[]) => channel === "subagents:rpc:list");
    const snapshot = async () => {
      await list({ requestId: "snapshot" });
      return b.pi.events.emit.mock.calls.at(-1)[1].data;
    };
    return { ...b, go, saved, snapshot };
  }

  it("keeps a queued TUI launch on the branch that requested it", async () => {
    vi.useFakeTimers();
    const runs = controllableRuns();
    const b = await tree();
    await spawn(b, b.parentCtx, "first");
    const queued = spawn(b, b.parentCtx, "second");
    expect(runAgent).toHaveBeenCalledTimes(1);
    b.go("beta");
    await vi.advanceTimersByTimeAsync(0);
    await queued;
    runs.settle("second");
    await vi.advanceTimersByTimeAsync(0);
    turnEnd(b);
    expect(b.saved()).toEqual([]);
    expect(sentContents(b)).toEqual([]);

    b.go("alpha");
    expect(b.saved()).toEqual(["second done"]);
    runs.settle("first");
    await vi.advanceTimersByTimeAsync(0);
  });

  it("keeps results and persisted records with the dispatch branch, without blocking active siblings", async () => {
    vi.useFakeTimers();
    const runs = controllableRuns();
    const b = await tree();
    await spawn(b, b.parentCtx, "alpha");
    turnEnd(b);
    b.go("beta");
    const beta = spawn(b, b.parentCtx, "beta");
    await vi.advanceTimersByTimeAsync(0);
    await beta;
    runs.settle("alpha");
    runs.settle("beta");
    await vi.advanceTimersByTimeAsync(0);
    turnEnd(b);
    expect(b.saved()).toEqual(["beta done"]);
    expect(sentContents(b)).toEqual([expect.stringContaining("beta done")]);
    expect(sentContents(b)[0]).not.toContain("alpha done");
    b.parent.running = false;
    b.go("later");
    await vi.advanceTimersByTimeAsync(500);
    b.go("alpha");
    await vi.advanceTimersByTimeAsync(500);
    expect(b.saved()).toEqual(["beta done", "alpha done"]);
    expect(sentContents(b)).toEqual([expect.stringContaining("beta done"), expect.stringContaining("alpha done")]);
  });

  it("rechecks an already held idle nudge, and only reports pending work to RPC on its branch", async () => {
    vi.useFakeTimers();
    const runs = controllableRuns();
    const b = await tree();
    b.parent.running = false;
    const id = agentIdOf(await spawn(b, b.parentCtx, "alpha"));
    runs.settle("alpha");
    await vi.advanceTimersByTimeAsync(10);
    const [, get] = b.pi.events.on.mock.calls.find(([channel]: string[]) => channel === "subagents:rpc:get");
    async function pending() {
      await get({ requestId: "pending", agentId: id });
      return JSON.stringify(b.pi.events.emit.mock.calls.at(-1)).includes('"notificationPending":true');
    }
    expect(await pending()).toBe(true);
    b.go("beta");
    expect(await pending()).toBe(false);
    await vi.advanceTimersByTimeAsync(500);
    expect(sentContents(b)).toEqual([]);
    b.go("alpha");
    expect(await pending()).toBe(true);
    await vi.advanceTimersByTimeAsync(500);
    expect(sentContents(b)).toEqual([expect.stringContaining("alpha done")]);
  });

  it.each(["async", "group"])("protects parked %s completions even after their live records expire", async defaultJoinMode => {
    vi.useFakeTimers();
    const runs = controllableRuns();
    const b = await tree({ defaultJoinMode });
    await spawn(b, b.parentCtx, "alpha");
    if (defaultJoinMode === "async") turnEnd(b);
    b.parent.running = false;
    b.go("beta");
    runs.settle("alpha");
    await vi.advanceTimersByTimeAsync(500);
    const parked = await b.snapshot();
    expect(parked.deliveryPending).toBe(true);
    expect(parked.agents[0]).not.toHaveProperty("notificationPending");
    await vi.advanceTimersByTimeAsync(11 * 60_000);
    expect(await b.snapshot()).toEqual({ agents: [], deliveryPending: true });
    b.lifecycle.get("agent_settled")();
    expect(b.lifecycle.has("turn_end")).toBe(true);
    if (defaultJoinMode === "group") turnEnd(b);
    b.go("later");
    await vi.advanceTimersByTimeAsync(500);
    expect(sentContents(b)).toEqual([expect.stringContaining("alpha done")]);
    expect(await b.snapshot()).toEqual({ agents: [] });
  });

  it.each(["read", "consume"])("allows an exact-id %s of an evicted parked run without injecting its result", async action => {
    vi.useFakeTimers();
    const runs = controllableRuns();
    const b = await tree();
    const prompt = "private".repeat(100);
    const id = agentIdOf(await spawn(b, b.parentCtx, prompt, { name: "secret-alias" }));
    turnEnd(b);
    b.parent.running = false;
    b.go("beta");
    runs.settle(prompt);
    await vi.advanceTimersByTimeAsync(11 * 60_000);
    expect(await b.snapshot()).toEqual({ agents: [], deliveryPending: true });
    const read = async (agent_id?: string) => (await b.tools.get("get_subagent_result").execute(
      "read", { agent_id }, undefined, undefined, b.parentCtx,
    )).content[0].text;
    expect(await read()).not.toContain("private");
    expect(await read("secret-alias")).toContain("Agent not found");
    expect((await b.snapshot()).deliveryPending).toBe(true);
    if (action === "read") {
      expect(await read(id)).toContain(prompt + " done");
    } else {
      const [, consume] = b.pi.events.on.mock.calls.find(([channel]: string[]) => channel === "subagents:rpc:consume");
      await consume({ requestId: "ack", agentId: id });
      expect(b.pi.events.emit).toHaveBeenCalledWith("subagents:rpc:consume:reply:ack", { success: true });
    }
    expect(await b.snapshot()).toEqual({ agents: [] });
    expect(await read(id)).toContain("Agent not found");
    expect(b.saved()).toEqual([]);
    b.go("later");
    await vi.advanceTimersByTimeAsync(500);
    expect(b.saved()).toEqual([prompt + " done"]);
    expect(sentContents(b)).toEqual([]);
  });

  it("prefers an earlier saved run on this branch without consuming its parked resume", async () => {
    vi.useFakeTimers();
    const runs = controllableRuns();
    const b = await tree();
    const id = agentIdOf(await spawn(b, b.parentCtx, "alpha"));
    runs.settle("alpha");
    await vi.advanceTimersByTimeAsync(0);
    turnEnd(b);
    const [, data] = b.pi.appendEntry.mock.calls.find(([kind]: string[]) => kind === "subagents:record");
    b.go("beta");
    await spawn(b, b.parentCtx, "again", { resume: id });
    turnEnd(b);
    b.go("alpha");
    b.parentCtx.sessionManager.getBranch = () => [{ type: "custom", customType: "subagents:record", data }];
    runs.settle("again");
    await vi.advanceTimersByTimeAsync(11 * 60_000);
    const read = await b.tools.get("get_subagent_result").execute("read", { agent_id: id }, undefined, undefined, b.parentCtx);
    expect(read.content[0].text).toContain("alpha done");
    expect(read.content[0].text).not.toContain("again done");
    const [, consume] = b.pi.events.on.mock.calls.find(([channel]: string[]) => channel === "subagents:rpc:consume");
    await consume({ requestId: "ack", agentId: id });
    expect(b.pi.events.emit).toHaveBeenCalledWith("subagents:rpc:consume:reply:ack", expect.objectContaining({ success: false }));
    expect(await b.snapshot()).toEqual({ agents: [], deliveryPending: true });
    b.go("beta");
    turnEnd(b);
    expect(sentContents(b)[1]).toContain("again done");
  });

  it("refuses an ambiguous id instead of reading or consuming another branch's run", async () => {
    vi.useFakeTimers();
    const runs = controllableRuns();
    const b = await tree();
    const id = agentIdOf(await spawn(b, b.parentCtx, "alpha"));
    turnEnd(b);
    b.go("beta");
    runs.settle("alpha");
    await vi.advanceTimersByTimeAsync(0);
    await spawn(b, b.parentCtx, "again", { resume: id });
    expect(b.pi.appendEntry).toHaveBeenCalledWith("subagents:record", expect.objectContaining({ id, status: "running", result: undefined }));
    turnEnd(b);
    b.parent.running = false;
    b.go("pivot");
    runs.settle("again");
    await vi.advanceTimersByTimeAsync(11 * 60_000);
    const read = await b.tools.get("get_subagent_result").execute("read", { agent_id: id }, undefined, undefined, b.parentCtx);
    expect(read.content[0].text).toContain("/tree");
    expect(read.content[0].text).not.toContain("done");
    const [, consume] = b.pi.events.on.mock.calls.find(([channel]: string[]) => channel === "subagents:rpc:consume");
    await consume({ requestId: "ack", agentId: id });
    expect(b.pi.events.emit).toHaveBeenCalledWith("subagents:rpc:consume:reply:ack", { success: false, error: expect.stringContaining("/tree") });
    expect(b.saved()).toEqual([]);
    b.go("alpha");
    await vi.advanceTimersByTimeAsync(500);
    expect(sentContents(b)).toEqual([expect.stringContaining("alpha done")]);
    expect((await b.snapshot()).deliveryPending).toBe(true);
    b.go("beta");
    await vi.advanceTimersByTimeAsync(500);
    expect(sentContents(b)[1]).toContain("again done");
    expect(await b.snapshot()).toEqual({ agents: [] });
  });

  it("does not walk back to a delivered, unread run on every RPC list", async () => {
    vi.useFakeTimers();
    const runs = controllableRuns();
    const b = await tree();
    await spawn(b, b.parentCtx, "alpha");
    runs.settle("alpha");
    await vi.advanceTimersByTimeAsync(0);
    b.go("later");
    const getEntry = vi.spyOn(b.parentCtx.sessionManager, "getEntry");
    expect((await b.snapshot()).agents[0].notificationPending).toBe(true);
    expect(getEntry).toHaveBeenCalledWith("later");
    turnEnd(b);
    getEntry.mockClear();
    expect((await b.snapshot()).agents[0]).not.toHaveProperty("notificationPending");
    expect(getEntry).not.toHaveBeenCalled();
  });

  it("reports a pending handoff even to a listener querying list inside the completion event", async () => {
    vi.useFakeTimers();
    const runs = controllableRuns();
    const b = await tree();
    await spawn(b, b.parentCtx, "alpha");
    const [, list] = b.pi.events.on.mock.calls.find(([channel]: string[]) => channel === "subagents:rpc:list");
    b.pi.events.emit.mockImplementation((channel: string) => {
      if (channel === "subagents:completed") void list({ requestId: "immediate" });
    });
    runs.settle("alpha");
    await vi.advanceTimersByTimeAsync(0);
    expect(b.pi.events.emit).toHaveBeenCalledWith("subagents:rpc:list:reply:immediate", {
      success: true, data: { agents: expect.any(Array), deliveryPending: true },
    });
    turnEnd(b);
    expect(await b.snapshot()).not.toHaveProperty("deliveryPending");
  });

  it("protects both group holds and clears them on explicit consumption", async () => {
    vi.useFakeTimers();
    const runs = controllableRuns();
    const b = await tree({ defaultJoinMode: "group" });
    const id = agentIdOf(await spawn(b, b.parentCtx, "alpha"));
    const second = spawn(b, b.parentCtx, "sibling");
    await vi.advanceTimersByTimeAsync(0);
    await second;
    expect(await b.snapshot()).not.toHaveProperty("deliveryPending");
    runs.settle("alpha");
    await vi.advanceTimersByTimeAsync(0);
    expect((await b.snapshot()).deliveryPending).toBe(true);
    turnEnd(b);
    b.go("beta");
    expect((await b.snapshot()).deliveryPending).toBe(true);
    const [, consume] = b.pi.events.on.mock.calls.find(([channel]: string[]) => channel === "subagents:rpc:consume");
    await consume({ requestId: "read", agentId: id });
    expect(await b.snapshot()).not.toHaveProperty("deliveryPending");
    runs.settle("sibling");
    await vi.advanceTimersByTimeAsync(0);
    expect((await b.snapshot()).deliveryPending).toBe(true);
    b.go("alpha");
    turnEnd(b);
    expect(sentContents(b)[0]).not.toContain("alpha done");
    expect(await b.snapshot()).not.toHaveProperty("deliveryPending");
  });

  it("does not wake the old leaf while /tree is preparing, including a veto with no session_tree", async () => {
    vi.useFakeTimers();
    const runs = controllableRuns();
    const b = await tree();
    b.parent.running = false;
    await spawn(b, b.parentCtx, "alpha");
    b.parentCtx.isIdle = () => false;
    runs.settle("alpha");
    await vi.advanceTimersByTimeAsync(500);
    expect(sentContents(b)).toEqual([]);
    b.parentCtx.isIdle = () => true;
    await vi.advanceTimersByTimeAsync(500);
    expect(sentContents(b)).toEqual([expect.stringContaining("alpha done")]);
  });

  it("allows explicit live retrieval off-branch without later notifying again", async () => {
    vi.useFakeTimers();
    const runs = controllableRuns();
    const b = await tree();
    const id = agentIdOf(await spawn(b, b.parentCtx, "alpha"));
    b.go("beta");
    runs.settle("alpha");
    await vi.advanceTimersByTimeAsync(0);
    expect((await b.snapshot()).deliveryPending).toBe(true);
    const result = await b.tools.get("get_subagent_result").execute("read", { agent_id: id }, undefined, undefined, b.parentCtx);
    expect(await b.snapshot()).not.toHaveProperty("deliveryPending");
    expect(result.content[0].text).toContain("alpha done");
    expect(b.saved()).toEqual([]);
    b.go("alpha");
    turnEnd(b);
    expect(b.saved()).toEqual(["alpha done"]);
    expect(sentContents(b)).toEqual([]);
  });

  it("does not mix a held group with a resume of its member on a sibling branch", async () => {
    vi.useFakeTimers();
    const runs = controllableRuns();
    const b = await tree({ defaultJoinMode: "group" });
    const id = agentIdOf(await spawn(b, b.parentCtx, "alpha"));
    const sibling = spawn(b, b.parentCtx, "sibling");
    await vi.advanceTimersByTimeAsync(0);
    await sibling;
    turnEnd(b);
    b.go("beta");
    runs.settle("alpha");
    await vi.advanceTimersByTimeAsync(0);
    await spawn(b, b.parentCtx, "again", { resume: id });
    expect(b.pi.appendEntry).toHaveBeenCalledWith("subagents:record", expect.objectContaining({ id, status: "running", result: undefined }));
    turnEnd(b);
    runs.settle("again");
    runs.settle("sibling");
    await vi.advanceTimersByTimeAsync(0);
    turnEnd(b);
    expect(b.saved()).toEqual(["again done"]);
    expect(sentContents(b)).toEqual([expect.stringContaining("again done")]);
    expect(sentContents(b)[0]).not.toContain("sibling done");
    b.go("later");
    turnEnd(b);
    expect(sentContents(b)[1]).toContain("alpha done");
    expect(sentContents(b)[1]).toContain("sibling done");
    expect(sentContents(b)[1]).not.toContain("again done");
  });
});

describe("completion delivery to a running parent", () => {
  it("holds a completion until the parent's turn ends, then steers it in", async () => {
    vi.useFakeTimers();
    const runs = controllableRuns();
    const b = await boot();
    await spawn(b, b.parentCtx, "alpha");

    runs.settle("alpha");
    await vi.advanceTimersByTimeAsync(60_000);
    expect(b.pi.sendMessage).not.toHaveBeenCalled();

    turnEnd(b);
    expect(b.pi.sendMessage).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ content: expect.stringContaining("alpha done") }),
      { deliverAs: "steer", triggerTurn: true },
    );
  });

  it("sends a completion that landed after the run's last turn once the run ends", async () => {
    vi.useFakeTimers();
    const runs = controllableRuns();
    const b = await boot();
    await spawn(b, b.parentCtx, "alpha");
    turnEnd(b, "stop"); // the run's final turn: nothing pending yet

    runs.settle("alpha");
    await vi.advanceTimersByTimeAsync(0);
    b.lifecycle.get("agent_end")({ type: "agent_end", messages: [] });
    await vi.advanceTimersByTimeAsync(200);

    expect(sentContents(b)).toEqual([expect.stringContaining("alpha done")]);
  });

  it("drains a headless completion between the final turn and settlement, preserving prior entries", async () => {
    vi.useFakeTimers();
    const runs = controllableRuns();
    const b = await boot();
    b.parentCtx.mode = "json";
    await b.lifecycle.get("agent_start")({}, b.parentCtx);
    await spawn(b, b.parentCtx, "alpha");
    turnEnd(b, "stop");
    await b.lifecycle.get("agent_end")({ type: "agent_end", messages: [] });
    runs.settle("alpha");
    await vi.advanceTimersByTimeAsync(0);
    const first = { type: "custom", customType: "peer", data: 1 };
    const settle = () => b.lifecycle.get("agent_before_settle")({ outcome: "completed", entries: [first] }, b.parentCtx);
    expect(await settle()).toMatchObject({ continue: true, entries: [first, { content: expect.stringContaining("alpha done") }] });
    expect(await settle()).toBeUndefined();
    await vi.advanceTimersByTimeAsync(500);
    expect(sentContents(b)).toEqual([]);
  });

  it("sends a completion that landed while the ending run was still open, once the run settles", async () => {
    vi.useFakeTimers();
    const runs = controllableRuns();
    const b = await boot();
    await spawn(b, b.parentCtx, "alpha");
    turnEnd(b, "stop");
    b.lifecycle.get("agent_end")({ type: "agent_end", messages: [] });

    runs.settle("alpha"); // lands while a later agent_end listener still holds the run open
    await vi.advanceTimersByTimeAsync(0);
    b.parent.running = false;
    b.lifecycle.get("agent_settled")?.({ type: "agent_settled", aborted: false });
    await vi.advanceTimersByTimeAsync(200);

    expect(sentContents(b)).toEqual([expect.stringContaining("alpha done")]);
  });

  it("drops what is still pending when the session shuts down", async () => {
    vi.useFakeTimers();
    const runs = controllableRuns();
    const b = await boot();
    b.parent.running = false;
    await spawn(b, b.parentCtx, "alpha");
    runs.settle("alpha");
    await vi.advanceTimersByTimeAsync(0);

    await b.lifecycle.get("session_shutdown")();
    await vi.advanceTimersByTimeAsync(1_000);

    expect(b.pi.sendMessage).not.toHaveBeenCalled();
  });

  it("delivers an aborted turn's completion once the run ends, starting a turn, as Claude Code does after Esc", async () => {
    vi.useFakeTimers();
    const runs = controllableRuns();
    const b = await boot();
    await spawn(b, b.parentCtx, "alpha");
    runs.settle("alpha");
    await vi.advanceTimersByTimeAsync(0);

    turnEnd(b, "aborted");
    // Sent now, it would land in the queue pi clears on Esc.
    expect(b.pi.sendMessage).not.toHaveBeenCalled();

    b.parent.running = false;
    b.lifecycle.get("agent_end")({ type: "agent_end", messages: [] });
    await vi.advanceTimersByTimeAsync(200);
    expect(b.pi.sendMessage).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ content: expect.stringContaining("alpha done") }),
      { deliverAs: "steer", triggerTurn: true },
    );
  });
  it("drops a completion whose result another extension consumed over RPC before the boundary", async () => {
    vi.useFakeTimers();
    const runs = controllableRuns();
    const b = await boot();
    const id = agentIdOf(await spawn(b, b.parentCtx, "alpha"));
    runs.settle("alpha");
    await vi.advanceTimersByTimeAsync(0);

    const [, consume] = b.pi.events.on.mock.calls.find(([channel]: any[]) => channel === "subagents:rpc:consume");
    await consume({ requestId: "r1", agentId: id });
    turnEnd(b);

    expect(b.pi.events.emit).toHaveBeenCalledWith("subagents:rpc:consume:reply:r1", expect.objectContaining({ success: true }));
    expect(b.pi.sendMessage).not.toHaveBeenCalled();
  });
});

describe("a completion pending while its agent is resumed", () => {
  const resume = (b: BootedPi, parentCtx: any, id: string, prompt: string, background: boolean) =>
    b.tools.get("Agent").execute(
      `call-${prompt}`,
      { prompt, description: prompt, subagent_type: "general-purpose", resume: id, run_in_background: background },
      undefined, undefined, parentCtx,
    );

  it("keeps turn delivery through cleanup, disarms at rest and re-arms on resume", async () => {
    vi.useFakeTimers();
    const runs = controllableRuns();
    const b = await boot();
    const cleanup = Promise.withResolvers<WorktreeModule.WorktreeCleanupResult>();
    vi.mocked(createWorktree).mockResolvedValueOnce({ path: "/wt", workPath: "/wt", branch: "b", baseSha: "s" });
    vi.mocked(cleanupWorktree).mockReturnValueOnce(cleanup.promise);
    const id = agentIdOf(await spawn(b, b.parentCtx, "alpha", { isolation: "worktree" }));
    turnEnd(b, "stop");
    runs.settle("alpha");
    await vi.advanceTimersByTimeAsync(0);
    // Status is terminal but the notification is still behind worktree cleanup.
    b.lifecycle.get("agent_settled")();
    cleanup.resolve({ hasChanges: false });
    await vi.advanceTimersByTimeAsync(0);
    turnEnd(b);
    expect(sentContents(b)).toEqual([expect.stringContaining("alpha done")]);
    b.lifecycle.get("agent_settled")();
    expect(b.lifecycle.has("turn_end")).toBe(false);

    await resume(b, b.parentCtx, id, "again", true);
    runs.settle("again");
    await vi.advanceTimersByTimeAsync(0);
    turnEnd(b);
    expect(sentContents(b)).toEqual([expect.stringContaining("alpha done"), expect.stringContaining("again done")]);
  });

  it("still reports the first run when a background resume starts before the boundary", async () => {
    vi.useFakeTimers();
    const runs = controllableRuns();
    const b = await boot();
    const id = agentIdOf(await spawn(b, b.parentCtx, "alpha"));
    runs.settle("alpha");
    await vi.advanceTimersByTimeAsync(0);

    await resume(b, b.parentCtx, id, "again", true);
    turnEnd(b);
    expect(sentContents(b)).toEqual([expect.stringContaining("alpha done")]);

    runs.settle("again");
    await vi.advanceTimersByTimeAsync(0);
    turnEnd(b);
    expect(sentContents(b)).toEqual([expect.stringContaining("alpha done"), expect.stringContaining("again done")]);
  });

  it("still reports the first run, not the inline result, when a foreground resume runs before the boundary", async () => {
    vi.useFakeTimers();
    const runs = controllableRuns();
    const b = await boot();
    const id = agentIdOf(await spawn(b, b.parentCtx, "alpha"));
    runs.settle("alpha");
    await vi.advanceTimersByTimeAsync(0);

    const inline = resume(b, b.parentCtx, id, "again", false);
    await vi.advanceTimersByTimeAsync(0);
    runs.settle("again");
    const delivered = await inline;
    expect(delivered.structuredContent.result).toContain("again done");
    const read = await b.tools.get("get_subagent_result").execute("read", { agent_id: id }, undefined, undefined, b.parentCtx);
    expect(read.structuredContent).toMatchObject({ alreadyRead: true, result: "again done" });
    turnEnd(b);

    const sent = sentContents(b);
    expect(sent).toEqual([expect.stringContaining("alpha done")]);
    expect(sent[0]).not.toContain("again done");
  });

  it("does not report a run whose result was read before a background resume", async () => {
    vi.useFakeTimers();
    const runs = controllableRuns();
    const b = await boot();
    const id = agentIdOf(await spawn(b, b.parentCtx, "alpha"));
    runs.settle("alpha");
    await vi.advanceTimersByTimeAsync(0);

    await b.tools.get("get_subagent_result").execute("read", { agent_id: id }, undefined, undefined, b.parentCtx);
    await resume(b, b.parentCtx, id, "again", true);
    turnEnd(b);

    expect(b.pi.sendMessage).not.toHaveBeenCalled();
  });
});

describe("`group` join mode — one notification per turn's batch", () => {
  /** A worktree copy that takes `ms`, or fails after it. */
  function worktreeAfter(ms: number, ok = true) {
    vi.mocked(createWorktree).mockImplementationOnce(async () => {
      await new Promise((r) => setTimeout(r, ms));
      return ok ? { path: "/tmp/wt", branch: "b", baseSha: "s", workPath: "/tmp/wt" } as any : undefined;
    });
  }

  it.each([1, 2])("waits for cleanup before notifying once for a batch of %i", async size => {
    vi.useFakeTimers();
    const runs = controllableRuns();
    const b = await boot({ defaultJoinMode: "group" });
    const cleanup = Promise.withResolvers<WorktreeModule.WorktreeCleanupResult>();
    vi.mocked(createWorktree).mockResolvedValueOnce({ path: "/wt", workPath: "/wt", branch: "b", baseSha: "s" });
    vi.mocked(cleanupWorktree).mockReturnValueOnce(cleanup.promise);
    await spawn(b, b.parentCtx, "isolated", { isolation: "worktree" });
    if (size === 2) {
      const sibling = spawn(b, b.parentCtx, "sibling");
      await vi.advanceTimersByTimeAsync(0);
      await sibling;
      runs.settle("sibling");
    }
    runs.settle("isolated");
    await vi.advanceTimersByTimeAsync(0);
    turnEnd(b);
    const early = sentContents(b);

    cleanup.resolve({ hasChanges: true, branch: "saved-work" });
    await vi.advanceTimersByTimeAsync(0);
    turnEnd(b);
    expect(sentContents(b)).toEqual([expect.stringContaining("saved-work")]);
    expect(early).toEqual([]);
    if (size === 2) expect(sentContents(b)[0]).toContain("sibling done");
    b.lifecycle.get("agent_settled")();
    expect(b.lifecycle.has("turn_end")).toBe(false);
  });

  it("groups a turn's worktree spawns whose copies finish far apart", async () => {
    vi.useFakeTimers();
    const runs = controllableRuns();
    const b = await boot({ defaultJoinMode: "group" });
    worktreeAfter(0);
    worktreeAfter(500);

    const calls = Promise.all([
      spawn(b, b.parentCtx, "fast-copy", { isolation: "worktree" }),
      spawn(b, b.parentCtx, "slow-copy", { isolation: "worktree" }),
    ]);
    await vi.advanceTimersByTimeAsync(500);
    await calls;
    turnEnd(b);

    runs.settle("fast-copy");
    runs.settle("slow-copy");
    await vi.advanceTimersByTimeAsync(1_000);
    turnEnd(b);

    expect(sentContents(b)).toEqual([expect.stringMatching(/^2 agent\(s\) finished[\s\S]*fast-copy done[\s\S]*slow-copy done/)]);
  });

  it("delivers a batch that finished before its turn ended, once, at that turn's end", async () => {
    vi.useFakeTimers();
    const runs = controllableRuns();
    const b = await boot({ defaultJoinMode: "group" });
    const calls = Promise.all([spawn(b, b.parentCtx, "one"), spawn(b, b.parentCtx, "two")]);
    await vi.advanceTimersByTimeAsync(0); // admit the second launch on its setImmediate
    await calls;
    runs.settle("one");
    runs.settle("two");
    await vi.advanceTimersByTimeAsync(1_000);
    expect(b.pi.sendMessage).not.toHaveBeenCalled();

    turnEnd(b);

    // The group alone — not each member again beside it.
    expect(sentContents(b)).toEqual([expect.stringMatching(/^2 agent\(s\) finished[\s\S]*one done[\s\S]*two done/)]);
  });

  it("leaves out a member whose result was consumed before the group was sent", async () => {
    vi.useFakeTimers();
    const runs = controllableRuns();
    const b = await boot({ defaultJoinMode: "group" });
    const calls = Promise.all([spawn(b, b.parentCtx, "read-early"), spawn(b, b.parentCtx, "unread")]);
    await vi.advanceTimersByTimeAsync(0);
    const [first] = await calls;
    turnEnd(b);
    runs.settle("read-early");
    runs.settle("unread");
    await vi.advanceTimersByTimeAsync(0);

    await b.tools.get("get_subagent_result").execute(
      "read", { agent_id: agentIdOf(first) }, undefined, undefined, b.parentCtx,
    );
    turnEnd(b);

    const [content] = sentContents(b);
    expect(content).toContain("unread done");
    expect(content).not.toContain("read-early done");
  });

  it("reports a turn's lone spawn as a single completion, not a group of one", async () => {
    vi.useFakeTimers();
    const runs = controllableRuns();
    const b = await boot({ defaultJoinMode: "group" });
    await spawn(b, b.parentCtx, "solo");
    turnEnd(b);

    runs.settle("solo");
    await vi.advanceTimersByTimeAsync(1_000);
    turnEnd(b);

    expect(sentContents(b)).toEqual([expect.stringMatching(/^<task-notification>/)]);
    expect(sentContents(b)[0]).toContain("solo done");
  });

  it("reports a lone spawn that finished before its turn ended as a single completion", async () => {
    vi.useFakeTimers();
    const runs = controllableRuns();
    const b = await boot({ defaultJoinMode: "group" });
    await spawn(b, b.parentCtx, "solo");
    runs.settle("solo");
    await vi.advanceTimersByTimeAsync(1_000);

    turnEnd(b);

    expect(sentContents(b)).toEqual([expect.stringMatching(/^<task-notification>/)]);
    expect(sentContents(b)[0]).toContain("solo done");
  });

  it("delivers a spawn made outside a parent turn, which has no turn end to wait for", async () => {
    vi.useFakeTimers();
    const runs = controllableRuns();
    const b = await boot({ defaultJoinMode: "group" });
    b.parent.running = false; // e.g. a direct `@handle` start
    await spawn(b, b.parentCtx, "mentioned");

    runs.settle("mentioned");
    await vi.advanceTimersByTimeAsync(1_000);

    expect(sentContents(b)).toEqual([expect.stringContaining("mentioned done")]);
  });

  it("does not hold a sibling for a spawn whose worktree failed late", async () => {
    vi.useFakeTimers();
    const runs = controllableRuns();
    const b = await boot({ defaultJoinMode: "group" });
    worktreeAfter(500, false);

    const calls = Promise.allSettled([
      spawn(b, b.parentCtx, "doomed", { isolation: "worktree" }),
      spawn(b, b.parentCtx, "sibling"),
    ]);
    await vi.advanceTimersByTimeAsync(500);
    const [doomed] = await calls;
    expect(doomed.status).toBe("rejected");
    turnEnd(b);

    runs.settle("sibling");
    await vi.advanceTimersByTimeAsync(1_000);
    turnEnd(b);

    expect(sentContents(b)).toEqual([expect.stringContaining("sibling done")]);
  });
});
