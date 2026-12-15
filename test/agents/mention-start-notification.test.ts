/**
 * A first mention starts a background task whose answer must reach the main conversation.
 * agent-mention-wiring.test.ts covers the corresponding resume path.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../src/agents/agent-runner.ts", async () => {
  const actual = await vi.importActual<typeof import("../../src/agents/agent-runner.ts")>("../../src/agents/agent-runner.ts");
  return { ...actual, runAgent: vi.fn() };
});

import { runAgent } from "../../src/agents/agent-runner.ts";
import subagentsExtension from "../../src/agents/index.ts";
import { ctx, type Hermetic, hermeticDir, makePi } from "./helpers/boot-extension.js";

let hermetic: Hermetic | undefined;
let booted: Map<string, any> | undefined;

beforeEach(() => {
  vi.useFakeTimers();
  vi.mocked(runAgent).mockReset();
});

afterEach(async () => {
  vi.useRealTimers();
  await booted?.get("session_shutdown")?.();
  delete (globalThis as any)[Symbol.for("pi-subagents:manager")];
  booted = undefined;
  hermetic?.restore();
  hermetic = undefined;
});

function fakeSession() {
  return {
    steer: vi.fn().mockResolvedValue(undefined),
    dispose: vi.fn(),
    getActiveToolNames: vi.fn(() => []),
  } as any;
}

function boot(settings: Record<string, unknown> = {}) {
  hermetic = hermeticDir({ settings });
  const b = makePi();
  subagentsExtension(b.pi);
  booted = b.lifecycle;
  return b;
}

const send = (lifecycle: Map<string, any>, text: string) =>
  lifecycle.get("input")({ type: "input", text, source: "interactive" }, ctx());

describe("an agent started by a mention", () => {
  it.each([{}, { agentMentions: "model" }])("relays its answer as a completion (settings: %j)", async settings => {
    const { pi, lifecycle } = boot(settings);
    vi.mocked(runAgent).mockResolvedValue({
      responseText: "found four planted bugs",
      session: fakeSession(),
      aborted: false,
      steered: false,
      failure: undefined,
    } as any);

    await send(lifecycle, "@Explore find the planted bugs in src/");
    await vi.advanceTimersByTimeAsync(500);

    expect(pi.sendMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        customType: "subagent-notification",
        content: expect.stringContaining("found four planted bugs"),
      }),
      expect.objectContaining({ triggerTurn: true }),
    );
  });
});
