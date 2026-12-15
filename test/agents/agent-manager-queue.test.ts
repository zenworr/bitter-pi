import { setImmediate } from "node:timers/promises";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { expect, it, vi } from "vitest";
import { AgentManager } from "../../src/agents/agent-manager.ts";

vi.mock("../../src/agents/agent-runner.ts", () => ({
  runAgent: async () => ({ responseText: "first", session: {}, aborted: false, steered: false }),
  resumeAgent: () => setImmediate({ text: "resumed", aborted: false, steered: false }),
}));
vi.mock("../../src/agents/worktree.ts", () => ({
  isWorktreeIsolationEnabled: () => true,
  createWorktree: async () => ({ path: "/wt", workPath: "/wt", branch: "b", baseSha: "abc" }),
  cleanupWorktree: () => setImmediate({ hasChanges: false }),
}));

it("waitForAll lets cleanup release the last slot and waits for the queued resume", async ({ onTestFinished }) => {
  const manager = new AgentManager(undefined, 1);
  onTestFinished(() => manager.dispose());
  const pi = {} as ExtensionAPI;
  const ctx = { cwd: "/tmp" } as ExtensionContext;
  const { id, record } = await manager.spawnAndWait(pi, ctx, "X", "first", { description: "first" });
  const blocker = manager.spawn(pi, ctx, "X", "other", {
    description: "other", isBackground: true, isolation: "worktree",
  });
  await manager.awaitStartup(blocker);
  expect(manager.getRecord(blocker)?.status).toBe("completed");
  await manager.resume(id, "more", undefined, { isBackground: true });
  expect(record.status).toBe("queued");

  // Check first: spinning on the previous promise starves both cleanup and Vitest's timeout.
  expect(record.promise).toBeUndefined();
  await manager.waitForAll();
  expect(record.result).toBe("resumed");
});
