import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AgentManager } from "../../src/agents/agent-manager.ts";
import { getGraceTurns, setGraceTurns } from "../../src/agents/agent-runner.ts";
import { fauxModelBackend } from "./helpers/faux-model-backend.js";
import { registerFauxProvider } from "./helpers/pi-ai.js";

// Real child session and event bus; stand in only for Background and the provider.
describe("Background activations belong to one subagent run", () => {
  let cwd: string;
  let faux: ReturnType<typeof registerFauxProvider>;
  let manager: AgentManager;
  const grace = getGraceTurns();
  const background = {
    open: vi.fn(),
    close: vi.fn(),
    poll: vi.fn(),
  };
  beforeEach(() => {
    cwd = mkdtempSync(join(tmpdir(), "child-background-"));
    mkdirSync(join(cwd, ".pi/extensions"), { recursive: true });
    writeFileSync(join(cwd, ".pi/extensions/wake.ts"),
      'export default pi => pi.events.on("pi-background:child:v1", ({ attach }) => attach(globalThis.testChildBackground));');
    vi.stubGlobal("testChildBackground", background);
    background.open.mockReset();
    background.close.mockReset();
    background.poll.mockReset();
    manager = new AgentManager();
    faux = registerFauxProvider({ tokensPerSecond: 100_000 });
  });
  afterEach(async () => {
    await manager.dispose();
    setGraceTurns(grace);
    faux.unregister();
    vi.unstubAllGlobals();
    rmSync(cwd, { recursive: true, force: true });
  });

  function spawn(maxTurns?: number) {
    const model = faux.getModel();
    const { modelRegistry, modelRuntime } = fauxModelBackend(model);
    modelRegistry.runtime = modelRuntime;
    const ctx = { cwd, model, modelRegistry, isProjectTrusted: () => true, getSystemPrompt: () => "Parent" } as ExtensionContext;
    const pi = { exec: async () => ({ code: 1, stdout: "", stderr: "" }) } as ExtensionAPI;
    const id = manager.spawn(pi, ctx, "Explore", "Check", { description: "Check", model, maxTurns, isBackground: true });
    return manager.getRecord(id)!;
  }

  const wake = { message: { customType: "test:notice", content: "job done", display: true } };
  it("keeps the slot, accounts for the wake turn, and reopens only on resume", async () => {
    const gate = Promise.withResolvers<void>();
    background.poll.mockReturnValueOnce({ changed: gate.promise }).mockReturnValueOnce(wake);
    faux.setResponses([fauxAssistantMessage("waiting"), fauxAssistantMessage("done"), fauxAssistantMessage("resumed")]);
    const record = spawn();
    await vi.waitFor(() => expect(background.poll).toHaveBeenCalledOnce());
    expect(record.status).toBe("running");
    expect(background.close).not.toHaveBeenCalled();
    gate.resolve();
    await record.promise;
    expect(record.result).toBe("done");
    expect(record.session?.messages).toContainEqual(expect.objectContaining({ role: "custom", content: "job done" }));
    expect(background.close).toHaveBeenCalledOnce();
    await manager.resume(record.id, "Again");
    expect(record.result).toBe("resumed");
    expect(background.open).toHaveBeenCalledTimes(2);
    expect(background.close).toHaveBeenCalledTimes(2);
  });

  it.each(["stop", "abortAll", "dispose"])("%s wins against an already signalled activation", async (method) => {
    const gate = Promise.withResolvers<void>();
    background.poll.mockReturnValueOnce({ changed: gate.promise }).mockReturnValueOnce(wake);
    faux.setResponses([fauxAssistantMessage("waiting"), fauxAssistantMessage("orphan")]);
    const record = spawn();
    await vi.waitFor(() => expect(background.poll).toHaveBeenCalledOnce());
    gate.resolve();
    if (method === "stop") manager.abort(record.id);
    else if (method === "abortAll") {
      expect(manager.abortAll()).toBe(1);
      expect(await manager.resume(record.id, "too soon")).toBeUndefined();
    } else await manager.dispose();
    await record.promise;
    expect(record.status).toBe("stopped");
    expect(background.close).toHaveBeenCalled();
    expect(faux.state.callCount).toBe(1);
  });

  it("refuses provider dispatch when stop lands during wake preflight", async () => {
    const gate = Promise.withResolvers<void>();
    const preflight = Promise.withResolvers<void>();
    background.poll.mockReturnValueOnce({ changed: gate.promise }).mockReturnValueOnce(wake);
    faux.setResponses([fauxAssistantMessage("waiting"), fauxAssistantMessage("resumed")]);
    const record = spawn();
    await vi.waitFor(() => expect(background.poll).toHaveBeenCalledOnce());
    const session = record.session!;
    const stream = session.agent.streamFunction;
    const transform = session.agent.transformContext;
    const send = session.sendCustomMessage.bind(session);
    const dispatch = vi.spyOn(session, "sendCustomMessage").mockImplementation(async (message, options) => {
      await preflight.promise;
      await send(message, options);
    });
    gate.resolve();
    await vi.waitFor(() => expect(dispatch).toHaveBeenCalledOnce());
    expect(session.agent.streamFunction).toBe(stream);
    manager.abort(record.id);
    preflight.resolve();
    await record.promise;
    expect(session.agent.transformContext).toBe(transform);
    expect(record.status).toBe("stopped");
    expect(faux.state.callCount).toBe(1);
    await manager.resume(record.id, "Again");
    expect(record.result).toBe("resumed");
  });

  it("does not start an already cancelled detached resume", async () => {
    faux.setResponses([fauxAssistantMessage("done"), fauxAssistantMessage("orphan")]);
    const record = spawn();
    await record.promise;
    await manager.resume(record.id, "Again", AbortSignal.abort(), { isBackground: true });
    await record.promise;
    expect(record.status).toBe("stopped");
    expect(faux.state.callCount).toBe(1);
  });

  it("revokes the owner on a turn limit or a failed prompt without taking a wake", async () => {
    setGraceTurns(1);
    faux.setResponses([fauxAssistantMessage("waiting"), fauxAssistantMessage("last"),
      fauxAssistantMessage("", { stopReason: "aborted", errorMessage: "cancelled" })]);
    const record = spawn(1);
    await record.promise;
    expect(record.status).toBe("aborted");
    expect(background.close).toHaveBeenCalled();
    background.close.mockClear();
    await manager.resume(record.id, "retry");
    expect(record.status).toBe("error");
    expect(background.close).toHaveBeenCalled();
    expect(background.poll).not.toHaveBeenCalled();
  });
});
