/**
 * headless-drain.test.ts — the `agent_before_settle` boundary that keeps a
 * headless parent (`pi -p`, JSON mode) open until its background work reports.
 *
 * The end-to-end behaviour — a real print-mode session staying open and the
 * parent reacting to the completion — is covered in
 * `subagents-print-mode-e2e.test.ts`. This file pins the boundary's own rules:
 * which modes drain, and the `headlessWaitMinutes` ceiling.
 */
import type { AgentSession } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("../../src/agents/agent-runner.ts", async original => ({ ...await original(), runAgent: vi.fn() }));

import { runAgent } from "../../src/agents/agent-runner.ts";
import { NOTIFICATION_HOLD_MS } from "../../src/agents/completion-outbox.ts";
import subagentsExtension from "../../src/agents/index.ts";
import { ctx, flush, type Hermetic, hermeticDir, makePi } from "./helpers/boot-extension.js";

const settleEvent = { entries: [], continue: false, context: {}, outcome: "completed" };

describe("headless drain at agent_before_settle", () => {
  let hermetic: Hermetic;
  let shutdown: (() => Promise<void>) | undefined;

  afterEach(async () => {
    vi.useRealTimers();
    await shutdown?.();
    shutdown = undefined;
    await flush();
    // A test that never shut down leaves its manager on the global registry.
    delete (globalThis as any)[Symbol.for("pi-subagents:manager")];
    hermetic.restore();
    vi.restoreAllMocks();
  });

  async function boot(mode: string, settings: Record<string, unknown> = {}) {
    hermetic = hermeticDir({ settings: { outputTranscript: false, ...settings } });
    const booted = makePi();
    subagentsExtension(booted.pi);
    const context = ctx({ cwd: hermetic.dir, mode });
    await booted.lifecycle.get("session_start")({}, context);
    await booted.lifecycle.get("agent_start")({}, context);
    shutdown = () => booted.lifecycle.get("session_shutdown")({ reason: "quit" }, context);
    const settle = (outcome: string = "completed") =>
      booted.lifecycle.get("agent_before_settle")({ ...settleEvent, outcome }, context);
    const spawn = async (label = "spin", status = "running") => {
      const finish = Promise.withResolvers<string>();
      vi.mocked(runAgent).mockImplementationOnce(async (_ctx, _type, _prompt, { signal }) => {
        signal?.addEventListener("abort", () => finish.resolve(""), { once: true });
        const responseText = await finish.promise;
        return {
          responseText, session: { dispose: vi.fn() } as unknown as AgentSession,
          aborted: signal?.aborted ?? false, steered: false,
        };
      });
      const result = await booted.tools.get("Agent").execute(
        `tc-${label}`,
        { prompt: label, description: label, subagent_type: "general-purpose", run_in_background: true },
        undefined, undefined, context,
      );
      const id = result.structuredContent.id;
      expect(result.content[0].text).toContain(`Agent ID: ${id}`);
      const record = Reflect.get(globalThis, Symbol.for("pi-subagents:manager")).getRecord(id);
      expect(result.structuredContent.status).toBe(status);
      expect(record.status).toBe(status);
      return { record, finish: finish.resolve };
    };
    return { booted, settle, spawn };
  }

  it.each(["tui", "rpc"])("does not wait in %s mode, where the session stays open", async (mode) => {
    const { booted, spawn } = await boot(mode);
    expect(booted.lifecycle.get("cache_warming_decision")()).toBeUndefined();
    await spawn();
    expect(booted.lifecycle.get("cache_warming_decision")()).toEqual({ action: "warm" });
    expect(booted.lifecycle.has("agent_before_settle")).toBe(false);
  });

  it.each(["error", "aborted"])("does not drain on a %s final turn, even with work pending", async (outcome) => {
    const { settle, spawn } = await boot("print");
    await spawn();
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);

    // Settles without waiting or forcing a turn: a failed/aborted run is one pi
    // is tearing down, as CompletionOutbox.onTurnEnd treats the same outcomes.
    const result = settle(outcome);
    await flush();
    expect(stderr.mock.calls.some((c: any[]) => String(c[0]).includes("Waiting for background work"))).toBe(false);
    await expect(result).resolves.toBeUndefined();
  });

  it("returns nothing when no background work is pending", async () => {
    const { booted, settle } = await boot("print");
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    expect(booted.lifecycle.has("turn_end")).toBe(false);
    await expect(settle()).resolves.toBeUndefined();
    expect(stderr.mock.calls.some((c: any[]) => String(c[0]).includes("Waiting for background work"))).toBe(false);
  });

  it.each(["print", "json"])("stops at headlessWaitMinutes in %s mode and reports on stderr without a turn", async mode => {
    const { booted, settle, spawn } = await boot(mode, { headlessWaitMinutes: 1 });
    const { record } = await spawn();
    expect(booted.lifecycle.get("cache_warming_decision")()).toEqual({ action: "warm" });
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });

    const result = settle();
    await vi.advanceTimersByTimeAsync(60_000);

    await expect(result).resolves.toBeUndefined();
    const lines = stderr.mock.calls.map((c: any[]) => String(c[0]));
    expect(lines.some(l => l.includes("Waiting for background work to finish (1 agent)"))).toBe(true);
    expect(lines.some(l => l.includes("still running after 1 min (1 agent); stopping it"))).toBe(true);
    expect(record.status).toBe("stopped");
    expect(booted.lifecycle.get("cache_warming_decision")()).toBeUndefined();
    // Its "stopped" notification is dropped, not sent later by the outbox's idle timer.
    await vi.advanceTimersByTimeAsync(NOTIFICATION_HOLD_MS + 50);
    expect(booted.pi.sendMessage.mock.calls.some((c: any[]) => c[0]?.customType === "subagent-notification")).toBe(false);
  });

  it("drains a queued successor and reports both agents in one continuation", async () => {
    const { settle, spawn } = await boot("json", { maxConcurrent: 1, defaultJoinMode: "async" });
    const first = await spawn("one");
    const next = await spawn("two", "queued");
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const drain = settle();
    expect(stderr).toHaveBeenCalledWith(expect.stringContaining("Waiting for background work to finish (2 agents)"));
    first.finish("first report");
    await flush();
    expect(next.record.status).toBe("running");
    next.finish("second report");
    const result = await drain;
    expect(result).toMatchObject({ continue: true, entries: [{ customType: "subagent-notification" }] });
    expect(result.entries[0].content).toContain("first report");
    expect(result.entries[0].content).toContain("second report");
    await expect(settle()).resolves.toBeUndefined();
  });

  it("keeps waiting with headlessWaitMinutes 0, the default", async () => {
    const { settle, spawn } = await boot("print");
    const { finish } = await spawn();
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });

    let settled = false;
    const drain = settle().then((result: unknown) => { settled = true; return result; });
    await vi.advanceTimersByTimeAsync(24 * 60 * 60_000);
    vi.useRealTimers();
    await flush();

    expect(settled).toBe(false);
    finish("report ready");
    await expect(drain).resolves.toMatchObject({
      continue: true,
      entries: [{ customType: "subagent-notification", content: expect.stringContaining("report ready") }],
    });
  });
});
