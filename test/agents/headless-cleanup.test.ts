import type { AgentSession } from "@earendil-works/pi-coding-agent";
import { expect, it, vi } from "vitest";
import { AgentManager } from "../../src/agents/agent-manager.ts";
import { runAgent } from "../../src/agents/agent-runner.ts";
import extension from "../../src/agents/index.ts";
import { cleanupWorktree, createWorktree } from "../../src/agents/worktree.ts";
import { ctx, hermeticDir, makePi } from "./helpers/boot-extension.js";

vi.mock("../../src/agents/agent-runner.ts", async original => ({ ...await original(), runAgent: vi.fn() }));
vi.mock("../../src/agents/worktree.ts", async original => ({ ...await original(), createWorktree: vi.fn(), cleanupWorktree: vi.fn() }));

const answer = { session: {} as AgentSession, responseText: "done", aborted: false, steered: false };

it("print mode delivers the final notification when only worktree cleanup remains", async ({ onTestFinished }) => {
  const env = hermeticDir({ settings: { outputTranscript: false } });
  onTestFinished(env.restore);
  const { pi, tools, lifecycle } = makePi();
  const context = ctx({ mode: "print" });
  extension(pi);
  onTestFinished(() => lifecycle.get("session_shutdown")({ reason: "quit" }, context));
  await lifecycle.get("session_start")({}, context);
  await lifecycle.get("agent_start")({}, context);

  const cleanup = Promise.withResolvers<void>();
  vi.mocked(createWorktree).mockResolvedValueOnce({ path: env.dir, workPath: env.dir, branch: "b", baseSha: "abc" });
  vi.mocked(runAgent).mockResolvedValueOnce(answer);
  vi.mocked(cleanupWorktree).mockImplementationOnce(async () => {
    await cleanup.promise;
    return { hasChanges: true, branch: "final-branch" };
  });
  const result = await tools.get("Agent").execute("tc", {
    prompt: "task", description: "task", subagent_type: "general-purpose", run_in_background: true, isolation: "worktree",
  }, undefined, undefined, context);
  expect(result.structuredContent.status).toBe("completed");
  const manager = Reflect.get(globalThis, Symbol.for("pi-subagents:manager"));
  const waited = manager.waitForAll().then(() => manager.getRecord(result.structuredContent.id).worktreeResult);
  const drain = lifecycle.get("agent_before_settle")({ entries: [], outcome: "completed" }, context);
  await Promise.resolve();
  cleanup.resolve();
  expect.soft(await waited).toMatchObject({ branch: "final-branch" });
  expect(await drain).toMatchObject({ continue: true, entries: [{ content: expect.stringContaining("final-branch") }] });
});

it("a rejected startup and an abandoned prompt do not hold the drain open", async ({ onTestFinished }) => {
  const manager = new AgentManager();
  onTestFinished(() => manager.dispose());
  const { pi } = makePi();
  vi.mocked(createWorktree).mockResolvedValueOnce(undefined);
  const failed = manager.spawn(pi, ctx(), "X", "fail", { description: "fail", isolation: "worktree" });
  await expect(manager.awaitStartup(failed)).rejects.toThrow(/worktree/);
  expect(manager.hasPendingRuns()).toBe(false);

  vi.mocked(runAgent).mockResolvedValueOnce({ ...answer, abandoned: new Promise(() => {}) });
  const id = manager.spawn(pi, ctx(), "X", "stop", { description: "stop", isBackground: true });
  manager.abort(id);
  await manager.waitForAll();
  expect(manager.isSettling(id)).toBe(true);
  expect(manager.hasPendingRuns()).toBe(false);
});
