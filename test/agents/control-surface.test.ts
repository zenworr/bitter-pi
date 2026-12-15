import type { AgentSession } from "@earendil-works/pi-coding-agent";
import { Value } from "typebox/value";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AGENT_RECORD_ENTRY_TYPE } from "../../src/agents/agent-record-entry.ts";
import { resumeAgent, runAgent } from "../../src/agents/agent-runner.ts";
import extension from "../../src/agents/index.ts";
import { cleanupWorktree, createWorktree } from "../../src/agents/worktree.ts";
import { ctx, hermeticDir, makePi, textOf } from "./helpers/boot-extension.js";

vi.mock("../../src/agents/agent-runner.ts", async original => ({
  ...await original(), runAgent: vi.fn(), resumeAgent: vi.fn(),
}));
vi.mock("../../src/agents/worktree.ts", async original => ({
  ...await original(), createWorktree: vi.fn(), cleanupWorktree: vi.fn(),
}));

const spawn = { subagent_type: "worker", prompt: "Task", description: "Test task", name: "review" };
const session = { dispose: vi.fn(), messages: [], model: { id: "sample", provider: "test" }, thinkingLevel: "medium" } as unknown as AgentSession;
const answer = { session, responseText: "report", aborted: false, steered: false, modelStopReason: "stop" as const };

describe("Agent control surface", () => {
  let env: ReturnType<typeof hermeticDir>;
  let host: ReturnType<typeof makePi>;
  let context: ReturnType<typeof ctx>;
  beforeEach(() => {
    env = hermeticDir({
      settings: { reportUsage: true, defaultMaxTurns: 17 },
      agentFiles: { worker: "---\nname: worker\ndescription: Test profile.\n---\nTest.", pinned: "---\nname: pinned\ndescription: Pin.\nmodel: absent/provider\n---\nTest." },
    });
    host = makePi();
    context = ctx();
    extension(host.pi);
  });
  afterEach(async () => {
    await host.lifecycle.get("session_shutdown")({}, context);
    env.restore();
    vi.clearAllMocks();
  });

  async function call(name: string, params: object) {
    const tool = host.tools.get(name);
    const result = await tool.execute("tc", params, undefined, undefined, context);
    expect(Value.Check(tool.outputSchema, result.structuredContent)).toBe(true);
    expect(JSON.parse(JSON.stringify(result.structuredContent))).toStrictEqual(result.structuredContent);
    return result;
  }

  it("publishes one roster and no retrieval recipes", () => {
    expect([...host.tools.keys()].sort()).toEqual([
      "Agent", "get_subagent_result", "steer_subagent", "stop_subagent", "subagent_history_file",
    ]);
    const agent = host.tools.get("Agent");
    expect(agent.parameters.properties).not.toHaveProperty("max_turns");
    expect(agent.parameters.properties).toHaveProperty("max_minutes");
    expect(host.tools.get("get_subagent_result").parameters.properties).not.toHaveProperty("verbose");
    expect(agent.description.match(/Test profile/g)).toHaveLength(1);
    expect(agent.description).toContain("absent/provider");
    for (const name of ["Agent", "get_subagent_result", "steer_subagent", "stop_subagent"]) {
      expect(host.tools.get(name).promptGuidelines).toBeUndefined();
    }
  });

  it("returns the foreground ID, effective settings and spend without exposing internal objects", async () => {
    vi.mocked(runAgent).mockImplementationOnce(async (_ctx, _type, _task, options) => {
      options?.onSessionCreated?.(session);
      options?.onAssistantUsage?.({ input: 5, output: 8, cacheWrite: 0 });
      return answer;
    });
    const result = await call("Agent", { ...spawn, run_in_background: false, max_turns: 2, max_minutes: 4 });
    const { id } = result.structuredContent;
    expect(result.structuredContent).toMatchObject({
      id: result.details.agentId, alias: "review", handle: "worker", status: "completed", result: "report",
      model: "test/sample", thinking: "medium", maxMinutes: 4, maxTurns: 17, usage: { totalTokens: 13 }, modelStopReason: "stop",
    });
    expect(result.structuredContent).not.toHaveProperty("session");
    expect(result.structuredContent).not.toHaveProperty("outputFile");
    expect(textOf(result)).toContain(id);
    expect(result.usage.totalTokens).toBe(13);
    expect(vi.mocked(runAgent).mock.calls[0][3]).toMatchObject({ maxTurns: 17, maxMinutes: 4 });
    const list = await call("get_subagent_result", {});
    expect(list.structuredContent).toHaveLength(1);
    expect(list.structuredContent[0]).not.toHaveProperty("result");
    const read = await call("get_subagent_result", { agent_id: [id, "review"] });
    expect(read.structuredContent).toMatchObject([{ id, result: "report" }]);
    expect(read.usage).toBeUndefined();
  });

  it("applies time limits to individual runs, not later resumes", async () => {
    vi.mocked(runAgent).mockResolvedValueOnce(answer);
    const { id } = (await call("Agent", { ...spawn, run_in_background: false, max_minutes: 3 })).structuredContent;
    vi.mocked(resumeAgent).mockResolvedValue({ text: "follow-up", steered: false, aborted: false });
    const resumed = await call("Agent", { ...spawn, resume: "review", run_in_background: false });
    expect(resumed.structuredContent).toMatchObject({ id, status: "completed", result: "follow-up" });
    expect(resumed.structuredContent).not.toHaveProperty("maxMinutes");
    expect(resumed.structuredContent).not.toHaveProperty("alreadyRead");
    const again = await call("get_subagent_result", { agent_id: id, wait: "any" });
    expect(again.structuredContent.alreadyRead).toBe(true);
    expect(vi.mocked(resumeAgent).mock.calls[0][2]?.maxMinutes).toBeUndefined();
    const background = await call("Agent", { ...spawn, resume: id, max_minutes: 7 });
    expect(background.structuredContent).toMatchObject({ id, maxMinutes: 7 });
    expect(vi.mocked(resumeAgent).mock.calls[1][2]?.maxMinutes).toBe(7);
  });

  it("reports provider truncation and keeps the failed run's output", async () => {
    vi.mocked(runAgent).mockResolvedValueOnce({ ...answer, partial: true, modelStopReason: "length", failure: "truncated" });
    const result = await call("Agent", { ...spawn, run_in_background: false });
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({ status: "error", result: "report", error: "truncated", partial: true, modelStopReason: "length" });
  });

  it("does not route unresolved pins to the parent model", async () => {
    const failed = await call("Agent", { ...spawn, subagent_type: "pinned" });
    expect(failed.isError).toBe(true);
    expect(failed.structuredContent.error).toContain("absent/provider");
    expect(runAgent).not.toHaveBeenCalled();
  });

  it("keeps wait timeouts, queued steering, partial stops and result consumption observable", async () => {
    let settle!: () => void;
    const abandoned = new Promise<void>(resolve => { settle = resolve; });
    vi.mocked(runAgent).mockImplementationOnce(async (_ctx, _type, _task, options) => {
      await new Promise(resolve => options?.signal?.addEventListener("abort", resolve, { once: true }));
      return { ...answer, abandoned, modelStopReason: "aborted" };
    });
    const { id } = (await call("Agent", spawn)).structuredContent;
    const running = await call("get_subagent_result", { agent_id: id, wait: true, timeout_ms: 0 });
    expect(running.structuredContent).toMatchObject({ id, status: "running", timedOut: true });
    const steer = await call("steer_subagent", { agent_id: "review", message: "Pause" });
    expect(steer.structuredContent).toMatchObject({ id, status: "queued" });
    const stop = await call("stop_subagent", { agent_id: id });
    settle();
    expect(stop.structuredContent).toMatchObject({ id, status: "stopped", stopReason: "caller", partial: true, settling: true, result: "report" });
    expect(textOf(stop)).toContain("settling");
    const repeated = await call("get_subagent_result", { agent_id: id, wait: "any" });
    expect(repeated.structuredContent.alreadyRead).toBe(true);
    expect(repeated.structuredContent).not.toHaveProperty("result");
  });

  it("preserves saved aliases, legacy output references, batch shape and missing references", async () => {
    const outputFile = "/tmp/legacy-agent.output";
    context.sessionManager.getBranch.mockReturnValue([{ type: "custom", customType: AGENT_RECORD_ENTRY_TYPE,
      data: { id: "abc", alias: "review", status: "completed", type: "worker", description: "done", result: "saved", outputFile, startedAt: 123 },
    }]);
    const read = await call("get_subagent_result", { agent_id: ["REVIEW", "abc", "missing"] });
    expect(read.structuredContent).toMatchObject([{ id: "abc", result: "saved", outputFile, saved: true }, { id: "missing", status: "error" }]);
    expect(read.structuredContent[0]).not.toHaveProperty("usage");
    expect(read.isError).not.toBe(true);
    expect((await call("get_subagent_result", { agent_id: ["missing", "unknown"] })).isError).toBe(true);
    expect((await call("get_subagent_result", {})).isError).not.toBe(true);
    for (const name of ["get_subagent_result", "steer_subagent", "stop_subagent"]) {
      expect((await call(name, { agent_id: "missing", message: "test" })).isError).toBe(true);
    }
  });

  it("waits through worktree cleanup without consuming a premature result", async () => {
    const { promise: done, resolve: finish } = Promise.withResolvers<void>();
    const { promise: cleaning, resolve: started } = Promise.withResolvers<void>();
    vi.mocked(createWorktree).mockResolvedValueOnce({ path: env.dir, workPath: env.dir, branch: "branch", baseSha: "abc" });
    vi.mocked(cleanupWorktree).mockImplementationOnce(async () => {
      started();
      await done;
      return { hasChanges: true, branch: "final-branch" };
    });
    vi.mocked(runAgent).mockResolvedValueOnce(answer);
    const { id } = (await call("Agent", { ...spawn, isolation: "worktree" })).structuredContent;
    await cleaning;
    const ref = { agent_id: id, wait: "any" };
    const early = await call("get_subagent_result", { ...ref, timeout_ms: 1 });
    const pending = call("get_subagent_result", ref);
    finish();
    const final = await pending;
    expect(early.structuredContent).toMatchObject({ settling: true, timedOut: true });
    expect(early.structuredContent).not.toHaveProperty("result");
    expect(final.structuredContent.result).toContain("final-branch");
    expect(final.structuredContent).not.toHaveProperty("alreadyRead");
  });

  it("distinguishes a sent steer from a queued message", async () => {
    const { promise, resolve } = Promise.withResolvers<void>();
    const steer = vi.fn();
    vi.mocked(runAgent).mockImplementationOnce(async (_ctx, _type, _task, options) => {
      options?.onSessionCreated?.(Object.assign(Object.create(session), { steer }));
      await promise;
      return answer;
    });
    const { id } = (await call("Agent", spawn)).structuredContent;
    const sent = await call("steer_subagent", { agent_id: id, message: "continue" });
    resolve();
    expect(sent.structuredContent).toEqual({ id, status: "sent" });
    expect(steer).toHaveBeenCalledWith("continue");
    await call("get_subagent_result", { agent_id: id, wait: true });
  });

  it("rechecks lost work only on branch change after a clean scan", async () => {
    await host.lifecycle.get("session_start")({}, context);
    const startTurn = host.lifecycle.get("before_agent_start");
    await startTurn({}, context);
    context.sessionManager.getBranch.mockClear();
    await startTurn({}, context);
    expect(context.sessionManager.getBranch).not.toHaveBeenCalled();
    await host.lifecycle.get("session_tree")({}, context);
    context.sessionManager.getBranch.mockClear();
    await startTurn({}, context);
    expect(context.sessionManager.getBranch).toHaveBeenCalledTimes(1);
  });
});
