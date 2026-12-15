import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type { AgentSession } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { serializeAgentFile } from "../src/agent-file-toggle.js";
import { AgentManager } from "../src/agent-manager.js";
import * as runner from "../src/agent-runner.js";
import { getAgentConfig, registerAgents } from "../src/agent-types.js";
import { loadCustomAgents } from "../src/custom-agents.js";
import subagents from "../src/index.js";
import { resolveModel } from "../src/model-resolver.js";
import { setScopeModelsEnabled } from "../src/model-scope.js";
import { createNestedSubagentTools } from "../src/nested-tools.js";
import { createWorkflowHost } from "../src/workflow/host.js";
import { ctx, type Hermetic, hermeticDir, makePi } from "./helpers/boot-extension.js";

const first = { provider: "local", id: "org/fast", name: "Fast" };
const second = { provider: "local", id: "other:free", name: "Other" };
const outside = { ...first, provider: "other" };
const models = [first, second, outside];
const ids = ["local/org/fast", "local/other:free"];
const profile = (model: string) => `---\nname: audit\nmodel: ${model}\n---\nAudit.`;
const base = { prompt: "Check", description: "Review", subagent_type: "audit" };
const flags = { aborted: false, steered: false };
const key = Symbol.for("pi-subagents:manager");
let home: Hermetic;
let boot: ReturnType<typeof makePi>;
let context: ReturnType<typeof ctx>;
let available: typeof models;
const registry = {
  getAvailable: () => available,
  getAll: () => models,
  find: (provider: string, id: string) => models.find(m => m.provider === provider && m.id === id),
};
function edit(source: string) {
  writeFileSync(join(home.dir, ".pi", "agents", "review.md"), source);
}
function call(options: Record<string, unknown> = {}) {
  return boot.tools.get("Agent").execute("tc", { ...base, ...options }, undefined, undefined, context);
}
function launch(model: unknown) {
  return Reflect.get(globalThis, key).spawn(boot.pi, context, "audit", "Check", { description: "check", model });
}

beforeEach(async () => {
  available = models;
  home = hermeticDir({
    settings: { toolDescriptionMode: "compact", agentMentions: "direct", outputTranscript: false, maxConcurrent: 1 },
    agentFiles: { review: profile(JSON.stringify(ids)) },
  });
  boot = makePi();
  context = ctx({ model: outside, modelRegistry: registry });
  vi.spyOn(runner, "runAgent").mockImplementation(async (_ctx, _type, _prompt, options) => {
    const session = { model: options.model, messages: [], dispose: vi.fn() } as unknown as AgentSession;
    options.onSessionCreated?.(session);
    return { ...flags, responseText: "ok", session };
  });
  vi.spyOn(runner, "resumeAgent").mockResolvedValue({ ...flags, text: "done" });
  subagents(boot.pi);
  await boot.lifecycle.get("session_start")({}, context);
});
afterEach(async () => {
  await boot.lifecycle.get("session_shutdown")({ reason: "reload" }, context);
  setScopeModelsEnabled(false);
  registerAgents(new Map());
  vi.restoreAllMocks();
  vi.useRealTimers();
  home.restore();
});

describe("profile model policy", () => {
  it("shows exact choices in order, not as pins, and preserves them on eject", async () => {
    const row = boot.tools.get("Agent").description.split("\n").find((line: string) => line.startsWith("- audit:"));
    expect(row).toContain("models (exact, first is default): local/org/fast | local/other:free");
    expect(row).not.toContain("pinned:");
    const config = getAgentConfig("audit")!;
    expect(config.model).toEqual(ids);
    edit(serializeAgentFile(config));
    expect(loadCustomAgents(home.dir).get("review")?.model).toEqual(ids);
    edit(profile("\n  - local/org/fast\n  - local/other:free"));
    await call();
    const result = await call({ model: ids[1], run_in_background: false });
    expect(result.details.modelName).toBe("other");
    expect(vi.mocked(runner.runAgent).mock.calls.map(args => args[3].model)).toEqual([first, second]);
  });

  it.each(["", "other:free", "other/org/fast", "local/*", "local/OTHER:free", " local/other:free", "local/other:free ", [ids[0]], null])(
    "refuses %j before background, foreground or scheduled launch", async model => {
      for (const opts of [{}, { run_in_background: false }, { schedule: "+1s" }]) {
        expect(await call({ model, ...opts })).toMatchObject({ isError: true, structuredContent: { status: "error" } });
      }
      expect(runner.runAgent).not.toHaveBeenCalled();
    },
  );

  it.each(["[]", "null", "false", "42", "{}", "''", "'*'", "[local/org/fast, 'local/*']", "[local/org/fast, /id]",
    "[local/org/fast, local/]", "[local/org/fast, ' local/id']", "[local/org/fast, bad]", "[local/org/fast, null]",
    "[local/org/fast, [local/id]]", "[local/org/fast, *]", "[local/org/fast", "[local/org/fast]\nmodel: other/org/fast",
  ])("fails closed on model: %s including an invalid non-default", async raw => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    edit(profile(raw));
    expect((await call()).isError).toBe(true);
    expect((await call({ model: ids[0] })).isError).toBe(true);
    expect(runner.runAgent).not.toHaveBeenCalled();
  });

  it.each(["name: 'Explore' # override\n", ""])("isolates broken model YAML, shadows the same built-in and recovers: %j", async name => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const path = join(home.dir, ".pi", "agents", name ? "custom.md" : "Explore.md");
    writeFileSync(path, `---\n${name}model: [local/org/fast, *]\n---\nBroken.`);
    expect(() => loadCustomAgents(home.dir, true)).toThrow(path);
    expect((await call({ subagent_type: "Explore" })).isError).toBe(true);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining(path));
    expect(runner.runAgent).not.toHaveBeenCalled();
    await call({ run_in_background: false });
    expect(vi.mocked(runner.runAgent).mock.calls[0][3].model).toBe(first);
    writeFileSync(path, `---\n${name}model: [local/other:free]\n---\nFixed.`);
    await call({ subagent_type: "Explore", run_in_background: false });
    expect(vi.mocked(runner.runAgent).mock.calls[1][3].model).toBe(second);
  });

  it("refuses an unclosed fence, recovers on edit, and honors a scalar shorthand pin", async () => {
    edit("---\nname: audit\nmodel: [local/org/fast]\n");
    expect((await call()).isError).toBe(true);
    edit(profile("other:free"));
    await call({ model: ids[0] });
    expect(runner.runAgent).toHaveBeenCalledOnce();
    expect(vi.mocked(runner.runAgent).mock.calls[0][3].model).toBe(second);
  });

  it("never substitutes a same-id provider, virtual route, or second choice for an unavailable default", async () => {
    available = [outside, second];
    expect((await call()).isError).toBe(true);
    expect(runner.runAgent).not.toHaveBeenCalled();
    await call({ model: ids[1] });
    expect(vi.mocked(runner.runAgent).mock.calls[0][3].model).toBe(second);
    available = models;
    for (const substitute of [outside, { ...first, api: "pi-virtual" }]) {
      expect(resolveModel(ids[0], { ...registry, find: () => substitute }, ids)).toContain("Model not found");
    }
    expect(resolveModel(ids[0], { find: registry.find }, ids)).toContain("Model not found");
  });

  it("keeps enabledModels independent: explicit choice errors, authored default warns", async () => {
    setScopeModelsEnabled(true);
    writeFileSync(join(home.dir, ".pi", "settings.json"), JSON.stringify({ enabledModels: [ids[1]] }));
    expect((await call({ model: ids[0] })).structuredContent.error).toContain("not in scope");
    expect(() => launch(ids[0])).toThrow("not in scope");
    expect(runner.runAgent).not.toHaveBeenCalled();
    await call();
    expect(context.ui.notify).toHaveBeenCalledWith(expect.stringContaining("out-of-scope"), "warning");
    await call({ model: ids[1] });
    expect(vi.mocked(runner.runAgent).mock.calls.map(args => args[3].model)).toEqual([first, second]);
  });

  it("applies the same policy to Symbol and RPC spawns, including object overrides and raw shorthand", async () => {
    const rpc = boot.pi.events.on.mock.calls.find(([event]: string[]) => event === "subagents:rpc:spawn")[1];
    for (const model of ["other:free", "other/org/fast", outside, { provider: "local/org", id: "fast" }]) {
      expect(() => launch(model)).toThrow(/model/i);
      await rpc({ requestId: "deny", type: "audit", prompt: "do", options: { model } });
      expect(boot.pi.events.emit).toHaveBeenCalledWith("subagents:rpc:spawn:reply:deny", expect.objectContaining({ success: false }));
    }
    expect(runner.runAgent).not.toHaveBeenCalled();
    await rpc({ requestId: "yes", type: "audit", prompt: "do", options: { model: { ...second, baseUrl: "ignored" } } });
    expect(vi.mocked(runner.runAgent).mock.calls[0][3].model).toBe(second);
    edit(profile("local/org/fast"));
    launch(second);
    expect(vi.mocked(runner.runAgent).mock.calls[1][3].model).toBe(first);
  });

  it("revalidates direct mentions and live resumes against current files", async () => {
    const mention = () => boot.lifecycle.get("input")({ source: "interactive", text: "@audit do" }, context);
    await mention();
    await Reflect.get(globalThis, key).waitForAll();
    expect(vi.mocked(runner.runAgent).mock.calls[0][3].model).toBe(first);
    edit(profile("[local/other:free]"));
    await mention();
    expect(context.ui.notify).toHaveBeenCalledWith(expect.stringContaining("not allowed"), "warning");
    for (const run_in_background of [true, false]) {
      expect((await call({ resume: "audit", run_in_background })).isError).toBe(true);
    }
    expect(runner.resumeAgent).not.toHaveBeenCalled();
    edit(profile(JSON.stringify(ids)));
    await call({ resume: "audit", run_in_background: false });
    expect(runner.resumeAgent).toHaveBeenCalledOnce();
  });

  it("rechecks stored model choices when jobs fire", async () => {
    vi.useFakeTimers();
    await call({ model: ids[1], schedule: "+1s" });
    edit(profile("[local/org/fast]"));
    await vi.advanceTimersByTimeAsync(1000);
    expect(runner.runAgent).not.toHaveBeenCalled();
    expect(boot.pi.events.emit).toHaveBeenCalledWith("subagents:scheduled", expect.objectContaining({ type: "error", error: expect.stringContaining("not allowed") }));
  });

  it("keeps nested and workflow launches and continuations on the same contract", async () => {
    const manager = new AgentManager();
    try {
      const [agent] = createNestedSubagentTools({ manager, pi: boot.pi, parentAgentId: "parent", depth: 1, maxSubagentDepth: 2, configCwd: home.dir, allowedSubagents: "all" });
      const child = (args: Record<string, unknown>) => agent.execute("tc", { ...base, ...args }, undefined, undefined, context);
      const host = createWorkflowHost({ pi: boot.pi, ctx: context, manager, reloadAgents: () => registerAgents(loadCustomAgents(home.dir)) });
      const spawn = (model: string) => host.spawnAgent({ agentType: "audit", index: 0, agentId: "step", prompt: "do", label: "test", model });
      expect(agent.description).toContain(ids.join(" | "));
      expect((await child({ model: "other:free" })).isError).toBe(true);
      expect((await spawn("other:free")).ok).toBe(false);
      expect(runner.runAgent).not.toHaveBeenCalled();
      await child({ model: ids[1] });
      const [nested] = manager.listAgents();
      expect((await spawn(ids[1])).ok).toBe(true);
      expect(vi.mocked(runner.runAgent).mock.calls.map(args => args[3].model)).toEqual([second, second]);
      edit(profile("[local/org/fast]"));
      expect((await child({ resume: nested.id })).isError).toBe(true);
      expect((await host.resumeAgent!("step", "continue")).ok).toBe(false);
      expect((await spawn(ids[1])).ok).toBe(false);
      expect(runner.resumeAgent).not.toHaveBeenCalled();
    } finally {
      await manager.dispose();
    }
  });
});
