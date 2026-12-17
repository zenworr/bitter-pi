// Scripted model provider for end-to-end tests. Each request reads the next reply from a script file,
// so the test controls exactly what the "model" does without network access or credentials.
// Requests are logged so the test can assert what Pi actually sent (wakes, evidence, privacy).
import { appendFileSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { fauxAssistantMessage, fauxProvider, fauxToolCall, type FauxResponseFactory } from "@earendil-works/pi-ai";

const dir = process.env.E2E_DIR!;

function next() {
  const file = `${dir}/main.json`;
  const queue = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : [];
  const reply = queue.shift() ?? { text: "ack" };
  writeFileSync(file, JSON.stringify(queue));
  return reply;
}

// Both SDK and CLI tests use only the tool calls and replies supplied by the fixtures.
export function scriptedProvider(replyFor: (messages: any[]) => any) {
  const faux = fauxProvider({
    provider: "script",
    models: [{ id: "main", contextWindow: 1_000_000 }],
    // Stream even the megabyte-sized command fixture in a single chunk.
    tokenSize: { min: 500_000, max: 500_000 },
  });
  const respond: FauxResponseFactory = async ({ messages }) => {
    faux.appendResponses([respond]);
    const reply = await replyFor(messages);
    const tool = reply.tool ?? (reply.code && { name: "codemode", arguments: { code: reply.code } });
    return tool
      ? fauxAssistantMessage(fauxToolCall(tool.name, tool.arguments), { stopReason: "toolUse" })
      : fauxAssistantMessage(reply.text);
  };
  faux.setResponses([respond]);
  return faux.provider;
}

export default function (pi: any) {
  pi.registerProvider(scriptedProvider((messages) => {
    appendFileSync(`${dir}/main.log`, JSON.stringify({ messages: JSON.stringify(messages) }) + "\n");
    return next();
  }));
  if (process.env.E2E_STATUS) {
    pi.events.on("bitter-pi:jobs:changed", (s: any) => writeFileSync(`${dir}/status.json`, JSON.stringify(s)));
    pi.registerCommand("e2e-status", { handler: async (_: string, ctx: any) => {
      pi.events.emit("bitter-pi:jobs:status", {
        sessionId: ctx.sessionManager.getSessionId(),
        respond: (s: any) => appendFileSync(`${dir}/replies.log`, JSON.stringify(s) + "\n"),
      });
    }});
  }
  // Hold a Pi boundary until the real job reads finish. The status bus intentionally
  // doesn't distinguish jobs that are running from those awaiting delivery.
  const waits: (() => Promise<void>)[] = [];
  if (process.env.E2E_VETO || process.env.E2E_BUSY) {
    pi.registerTool({
      name: "stage_exit", label: "Stage exit", description: "Track a gated fixture job for synchronization.",
      parameters: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
      async execute(_call: string, { id }: { id: string }, _signal: unknown, _update: unknown, ctx: any) {
        waits.push(async () => {
          const { result } = await ctx.executeTool("job_read", { id, view: "status", waitSeconds: 5 });
          if (result.structuredContent?.wake !== "pending") throw Error("Missing pending exit: " + id);
        });
        return { content: [{ type: "text", text: id }], details: {} };
      },
    });
  }
  if (process.env.E2E_BUSY) pi.on("tool_result", async (e: any) => {
    if (e.toolName === "bash") await Promise.all(waits.map(wait => wait()));
  });
  // Hold a manual compaction open while a result becomes ready.
  pi.on("session_before_compact", async (e: any) => {
    appendFileSync(`${dir}/compactions.log`, "compact\n");
    while (existsSync(`${dir}/slow-compaction`)) await new Promise((r) => setTimeout(r, 50));
    return { compaction: { summary: "scripted summary", tokensBefore: e.preparation.tokensBefore, firstKeptEntryId: e.preparation.firstKeptEntryId } };
  });
  if (process.env.E2E_VETO) {
    // continue:false cannot stop a natural tool continuation. Release the job at the final
    // assistant message, or after turn_end for a notice only settlement can propose.
    const release = process.env.E2E_VETO === "turn_end" ? "message_end" : "agent_end";
    const off = pi.on(release, async (e: any) => {
      if (e.type === "message_end" && e.message.stopReason !== "stop") return;
      off();
      writeFileSync(`${dir}/gate`, "");
      await Promise.all(waits.map(wait => wait()));
    });
    const veto = (e: any) => {
      if (!e.entries.some((x: any) => x.customType === "bitter-pi:job-exit")) return;
      appendFileSync(`${dir}/veto.log`, e.type + "\n");
      return { continue: false };
    };
    pi.on("turn_end", veto);
    pi.on("agent_before_settle", veto);
  }
  // RPC mode has no built-in /reload; this performs the same runtime reload the TUI command does.
  pi.registerCommand("e2e-reload", { description: "Reload the runtime", handler: async (_a: string, ctx: any) => ctx.reload() });
}
