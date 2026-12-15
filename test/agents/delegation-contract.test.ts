import type { AgentSession, ExtensionAPI, ExtensionToolContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AgentManager } from "../src/agent-manager.js";
import { agentRecordEntryData } from "../src/agent-record-entry.js";
import { resumeAgent, runAgent } from "../src/agent-runner.js";
import { formatAgentTypeList, registerAgents } from "../src/agent-types.js";
import { controlData } from "../src/control-result.js";
import { loadCustomAgents } from "../src/custom-agents.js";
import { resolveModel } from "../src/model-resolver.js";
import { createNestedSubagentTools } from "../src/nested-tools.js";
import { buildAgentPrompt, inheritableParentPrompt } from "../src/prompts.js";
import { SubagentScheduler } from "../src/schedule.js";
import type { ScheduleStore } from "../src/schedule-store.js";
import type { AgentConfig } from "../src/types.js";
import { createWorkflowHost } from "../src/workflow/host.js";

vi.mock("../src/agent-runner.js", () => ({ runAgent: vi.fn(), resumeAgent: vi.fn() }));
vi.mock("../src/custom-agents.js", () => ({ loadCustomAgents: vi.fn() }));

const profile: AgentConfig = {
  name: "review", description: "Review.", systemPrompt: "Review only.", promptMode: "append",
  builtinToolNames: ["read", "edit"], disallowedTools: ["edit"], extensions: true, skills: false,
  model: "local/org/model", inheritContext: false, maxTurns: 7,
};
const model = { provider: "local", id: "org/model", name: "Model" };
const registry = { getAvailable: () => [model], find: () => model };
const ctx = { cwd: process.cwd(), modelRegistry: registry } as unknown as ExtensionToolContext;
const pi = {} as ExtensionAPI;
const session = { model, dispose: vi.fn() } as unknown as AgentSession;
const request = { prompt: "Task", description: "Label", subagent_type: profile.name };
const flags = { aborted: false, steered: false };

it("excludes Pi's parent inventory but preserves policy and custom tools sections", () => {
  const policy = "<rules>\nProject policy\n</rules>\n\n<project_context>\n<tools>\nuser text\n</tools>\n</project_context>";
  const preamble = "You are a coding assistant running inside pi, a coding agent harness.";
  const inventory = "\n\n<tools>\n- write: Files\n</tools>";
  const suffix = `\n\n${policy}\n\n<cwd>\n/project\n</cwd>`;
  const inherited = inheritableParentPrompt(preamble + inventory + suffix, "/project");
  const prompt = buildAgentPrompt(profile, "/project", { isGitRepo: false, platform: "linux", branch: "" }, inherited);
  expect(prompt).toContain(policy);
  expect(prompt).toContain('<active_agent name="review"/>');
  expect(prompt).not.toContain("write: Files");
  expect(inheritableParentPrompt("Custom" + inventory + suffix, "/project")).toContain(inventory);
});

it("preserves slashes in provider-qualified model IDs and never strips a missing provider", () => {
  expect(resolveModel("local/org/model", registry)).toBe(model);
  expect(resolveModel("other/org/model", registry)).toContain("Model not found");
});

it("reports denied built-ins and explicit false pins accurately", () => {
  const list = formatAgentTypeList([profile.name], () => profile, true);
  expect(list).toContain("built-ins: read; extensions: dynamic");
  expect(list).toContain("model=local/org/model");
  expect(list).toContain("inherit_context=false");
  expect(list).not.toContain("edit");
});

it("rejects an unavailable workflow profile pin instead of inheriting the parent model", async () => {
  const manager = new AgentManager();
  registerAgents(new Map([[profile.name, { ...profile, model: "missing/org/model" }]]));
  try {
    const host = createWorkflowHost({ pi, ctx, manager });
    const result = await host.spawnAgent({ agentType: profile.name, agentId: "child", index: 0, prompt: "Task", label: "Label" });
    expect(result).toMatchObject({ ok: false, error: expect.stringContaining("missing/org/model") });
    expect(manager.listAgents()).toEqual([]);
  } finally {
    registerAgents(new Map());
    await manager.dispose();
  }
});

it("reports a scheduled pin that is unavailable at fire time without spawning", async () => {
  vi.useFakeTimers();
  const scheduler = new SubagentScheduler();
  const manager = new AgentManager();
  const emit = vi.fn();
  const job = scheduler.buildJob({ ...request, name: "review", model: "missing/org/model", schedule: "+1s" });
  const store = {
    list: () => [job], get: () => job,
    update: (_id: string, patch: Partial<typeof job>) => Object.assign(job, patch),
  } as unknown as ScheduleStore;
  try {
    scheduler.start({ events: { emit } } as unknown as ExtensionAPI, ctx, manager, store);
    vi.advanceTimersByTime(1000);
    expect(job.lastStatus).toBe("error");
    expect(emit).toHaveBeenCalledWith("subagents:scheduled", { type: "error", jobId: job.id, error: expect.stringContaining("missing/org/model") });
    expect(manager.listAgents()).toEqual([]);
  } finally {
    scheduler.stop();
    await manager.dispose();
    vi.useRealTimers();
  }
});

describe("nested controls with real ownership and settlement", () => {
  let manager: AgentManager;
  let agent: ToolDefinition;
  let get: ToolDefinition;
  let steer: ToolDefinition;
  let stop: ToolDefinition;
  beforeEach(() => {
    vi.mocked(loadCustomAgents).mockReturnValue(new Map([[profile.name, profile]]));
    manager = new AgentManager();
    [agent, get, steer, stop] = createNestedSubagentTools({
      manager, pi, parentAgentId: "parent", depth: 1, maxSubagentDepth: 2,
      configCwd: ctx.cwd, allowedSubagents: [profile.name],
    });
  });
  afterEach(async () => {
    await manager.dispose();
    vi.resetAllMocks();
  });

  function call(tool: ToolDefinition, args: Record<string, unknown>) {
    return tool.execute("call", args, undefined, undefined, ctx);
  }

  it("rejects an unavailable profile pin before spawn", async () => {
    vi.mocked(loadCustomAgents).mockReturnValue(new Map([[profile.name, { ...profile, model: "missing/org/model" }]]));
    const result = await call(agent, request);
    expect(result).toMatchObject({ isError: true, structuredContent: { status: "error", error: expect.stringContaining("missing/org/model") } });
    expect(manager.listAgents()).toEqual([]);
  });

  it("preserves partial output, resets metadata on resume and tracks foreground settlement", async () => {
    vi.mocked(runAgent).mockResolvedValueOnce({ ...flags, responseText: "progress", session, partial: true, modelStopReason: "stop" });
    const started = await call(agent, { ...request, max_turns: 2, inherit_context: true });
    const [record] = manager.listAgents();
    expect(started.structuredContent).toMatchObject({ id: record.id, partial: true, modelStopReason: "stop", maxTurns: 7, inheritContext: false });
    expect(record.result).toMatch(/Earlier progress.*\nprogress/);
    const saved = JSON.parse(JSON.stringify(agentRecordEntryData(record)));
    expect(controlData(saved)).toMatchObject({ saved: true, partial: true, modelStopReason: "stop", result: record.result });
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    vi.mocked(resumeAgent).mockImplementationOnce(async () => {
      await gate;
      return { ...flags, text: "finished", modelStopReason: "stop" };
    });
    const pending = call(agent, { ...request, resume: record.id });
    expect(manager.isSettling(record.id)).toBe(true);
    expect(record.partial).toBeUndefined();
    expect(record.modelStopReason).toBeUndefined();
    release();
    const resumed = await pending;
    expect(resumed.structuredContent).toMatchObject({ id: record.id, result: "finished", status: "completed" });
    expect(resumed.structuredContent).not.toHaveProperty("partial");
    expect(manager.isSettling(record.id)).toBe(false);
  });

  it("uses only the current run's time limit on nested and detached resumes", async () => {
    vi.mocked(runAgent).mockResolvedValueOnce({ ...flags, responseText: "first", session });
    vi.mocked(resumeAgent).mockResolvedValue({ ...flags, text: "done" });
    await call(agent, { ...request, max_minutes: 3 });
    const [record] = manager.listAgents();
    const next = await call(agent, { ...request, resume: record.id });
    expect(next.structuredContent).not.toHaveProperty("maxMinutes");
    const limited = await call(agent, { ...request, resume: record.id, max_minutes: 5 });
    expect(limited.structuredContent).toMatchObject({ maxMinutes: 5 });
    await manager.resume(record.id, "follow-up", undefined, { isBackground: true });
    await record.promise;
    expect(controlData(record)).not.toHaveProperty("maxMinutes");
    expect(vi.mocked(resumeAgent).mock.calls.map(call => call[2].maxMinutes)).toEqual([undefined, 5, undefined]);
  });

  it("suppresses a consumed result in any mode, including on the structured surface", async () => {
    vi.mocked(runAgent).mockResolvedValueOnce({ ...flags, session, responseText: "fragment", failure: "truncated", modelStopReason: "length", partial: true });
    await call(agent, { ...request, run_in_background: true });
    await manager.waitForAll();
    const [record] = manager.listAgents();
    expect(controlData(agentRecordEntryData(record))).toMatchObject({
      saved: true, modelStopReason: "length", partial: true, result: "fragment", error: "truncated",
    });
    const args = { agent_id: [record.id, "foreign"], wait: "any" };
    const first = await call(get, args);
    expect(first.structuredContent).toMatchObject([
      { id: record.id, status: "error", modelStopReason: "length", result: "fragment", partial: true },
      { id: "foreign", status: "error" },
    ]);
    const second = await call(get, args);
    expect(second.structuredContent).toMatchObject([{ alreadyRead: true }, { status: "error" }]);
    expect(JSON.stringify(second)).not.toContain("fragment");
  });

  it("returns structured timeout, steer, stop and settling information", async () => {
    let release!: () => void;
    const finishing = new Promise<void>(resolve => { release = resolve; });
    vi.mocked(runAgent).mockImplementationOnce(async (_ctx, _type, _prompt, options) => {
      await new Promise(resolve => options.signal!.addEventListener("abort", resolve, { once: true }));
      return { ...flags, session, responseText: "partial", abandoned: finishing };
    });
    await call(agent, { ...request, run_in_background: true });
    const [record] = manager.listAgents();
    const ref = { agent_id: record.id };
    expect((await call(get, { ...ref, wait: true, timeout_ms: 1 })).structuredContent).toMatchObject({ timedOut: true });
    expect((await call(steer, { ...ref, message: "more" })).structuredContent).toMatchObject({ id: record.id, status: "queued" });
    const result = await call(stop, ref);
    expect(result.structuredContent).toMatchObject({ id: record.id, status: "stopped", settling: true, result: "partial" });
    release();
    await finishing;
    expect((await call(get, ref)).structuredContent).not.toHaveProperty("settling");
  });
});
