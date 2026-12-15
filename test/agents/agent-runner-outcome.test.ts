import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai";
import type { AgentSession, AgentSessionEvent, ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type RunOptions, resumeAgent, runAgent } from "../src/agent-runner.js";
import { fauxModelBackend } from "./helpers/faux-model-backend.js";
import { registerFauxProvider } from "./helpers/pi-ai.js";

const overflow = "This model's maximum context length is 128000 tokens. However, your messages resulted in 150000 tokens.";
const fail = (text = "") => fauxAssistantMessage(text, { stopReason: "error", errorMessage: overflow });

// Real Pi prompt, tool loop, projection and recovery. Only the provider is scripted.
describe("agent-runner invocation outcome", () => {
  let cwd: string;
  let faux: ReturnType<typeof registerFauxProvider>;
  let session: AgentSession | undefined;

  beforeEach(() => {
    cwd = mkdtempSync(join(tmpdir(), "subagent-outcome-"));
    faux = registerFauxProvider({ tokensPerSecond: 100_000 });
  });
  afterEach(() => {
    session?.dispose();
    session = undefined;
    faux.unregister();
    rmSync(cwd, { recursive: true, force: true });
  });

  function spawn(options: Partial<RunOptions> = {}, prompt = "Check the fixture") {
    const model = faux.getModel();
    const { modelRegistry, modelRuntime } = fauxModelBackend(model);
    modelRegistry.runtime = modelRuntime;
    const ctx = { cwd, model, modelRegistry, isProjectTrusted: () => true, getSystemPrompt: () => "Parent" } as ExtensionContext;
    const pi = { exec: async () => ({ code: 1, stdout: "", stderr: "" }) } as unknown as ExtensionAPI;
    return runAgent(ctx, "Explore", prompt, {
      pi, model, isolated: true, nested: true, onSessionCreated: s => { session = s; }, ...options,
    });
  }

  it("sends slash tasks to the model on spawn and resume without dispatching child commands", async () => {
    mkdirSync(join(cwd, ".pi/extensions"), { recursive: true });
    writeFileSync(join(cwd, ".pi/extensions/name-tab.ts"),
      'export default function(pi) { pi.registerCommand("name-tab", { handler: async () => pi.setSessionName("command ran") }); }');
    faux.setResponses([fauxAssistantMessage("first reply"), fauxAssistantMessage("second reply")]);
    const first = await spawn({ isolated: false }, "/name-tab First");
    expect(first.session.extensionRunner.getCommand("name-tab")).toBeDefined();
    const next = await resumeAgent(first.session, "/name-tab Hello", { type: "Explore" });
    expect(first.responseText).toBe("first reply");
    expect(next.text).toBe("second reply");
    expect(first.session.messages.filter(m => m.role === "user").map(m => m.content)).toEqual([
      [{ type: "text", text: "/name-tab First" }], [{ type: "text", text: "/name-tab Hello" }],
    ]);
  });

  it("still expands explicit /skill:name tasks with their arguments", async () => {
    mkdirSync(join(cwd, ".pi/skills/probe"), { recursive: true });
    writeFileSync(join(cwd, ".pi/skills/probe/SKILL.md"), "---\nname: probe\ndescription: Check fixture\n---\nSkill body");
    faux.setResponses([fauxAssistantMessage("ready"), fauxAssistantMessage("done")]);
    const first = await spawn({ isolated: false });
    await resumeAgent(first.session, "/skill:probe Check this", { type: "Explore" });
    const task = first.session.messages.filter(m => m.role === "user").at(-1);
    expect(task?.content).toMatchObject([{ type: "text", text: expect.stringMatching(/Skill body[\s\S]*Check this/) }]);
  });

  it("reports overflow after a real tool even when Pi omits the error before recovery fails", async () => {
    writeFileSync(join(cwd, "example.txt"), "proof");
    faux.setResponses([
      fauxAssistantMessage([fauxText("I will check now."), fauxToolCall("read", { path: "example.txt" })], { stopReason: "toolUse" }),
      fail(),
    ]);
    const result = await spawn();
    expect(faux.state.callCount).toBe(2);
    expect(result.session.messages.at(-1)).toMatchObject({ role: "toolResult", isError: false });
    expect(result.failure).toBe(overflow);
    expect(result.responseText).toBe("I will check now.");
  });

  it("never borrows prior text on a failed resume or carries the error into the next resume", async () => {
    faux.setResponses([fauxAssistantMessage("previous"), fail(), fauxAssistantMessage("new result")]);
    const first = await spawn();
    const failed = await resumeAgent(first.session, "Continue", { type: "Explore" });
    expect(failed.failure).toBe(overflow);
    expect(failed.text).toBe("");
    const next = await resumeAgent(first.session, "Try again", { type: "Explore" });
    expect(next.failure).toBeUndefined();
    expect(next.text).toBe("new result");
  });

  it.each(["recovered", ""])("reports the actual response after real overflow recovery: %j", async answer => {
    mkdirSync(join(cwd, ".pi"));
    writeFileSync(join(cwd, ".pi/settings.json"), JSON.stringify({ compaction: { enabled: true, keepRecentTokens: 1 } }));
    faux.setResponses([fauxAssistantMessage("previous"), fail("discarded partial"), fauxAssistantMessage("summary"), fauxAssistantMessage("turn summary")]);
    const first = await spawn();
    const reasons: string[] = [];
    const result = await resumeAgent(first.session, "Continue the original task", {
      type: "Explore",
      onCompaction: e => {
        reasons.push(e.reason);
        faux.setResponses([fauxAssistantMessage(answer)]);
      },
    });
    expect(reasons).toEqual(["overflow"]);
    expect(faux.getPendingResponseCount()).toBe(0);
    expect(result.failure).toBeUndefined();
    expect(result.text).toBe(answer);
  });

  it("keeps partial text and does not prompt for structured output after terminal failure", async () => {
    faux.setResponses([fail("partial answer")]);
    const result = await spawn({ structuredOutput: { schema: { type: "object" }, check: () => true } });
    expect(faux.state.callCount).toBe(1);
    expect(result.failure).toBe(overflow);
    expect(result.responseText).toBe("partial answer");
  });

  it("does not call an omitted empty length stop a success", async () => {
    faux.setResponses([fauxAssistantMessage([], { stopReason: "length" })]);
    const result = await spawn();
    expect(result.failure).toMatch(/token limit/);
  });

  it("does not report a provider-side abort as success", async () => {
    faux.setResponses([fauxAssistantMessage("partial", { stopReason: "aborted", errorMessage: "provider cancelled" })]);
    const result = await spawn();
    expect(result.failure).toBe("provider cancelled");
    expect(result.responseText).toBe("partial");
  });
});

// A torn-off tool batch is not normally producible by a well-behaved Pi loop.
it("does not treat one returned tool result as completion of a whole batch", async () => {
  const calls = [fauxToolCall("read", {}), fauxToolCall("read", {})];
  let emit: (e: AgentSessionEvent) => void;
  const session = {
    messages: [],
    subscribe(listener: typeof emit) { emit = listener; return () => {}; },
    async prompt() {
      emit({ type: "message_end", message: fauxAssistantMessage(calls, { stopReason: "toolUse" }) });
      emit({ type: "message_end", message: {
        role: "toolResult", toolName: "read", toolCallId: calls[0].id, content: [], isError: false, timestamp: Date.now(),
      } });
    },
  } as unknown as AgentSession;
  const result = await resumeAgent(session, "Check both", { type: "Explore" });
  expect(result.failure).toMatch(/before the tool returned/);
});
