// Scripted model provider for end-to-end tests. Each request reads the next reply from a script file,
// so the test controls exactly what the "model" does without network access or credentials.
// Requests are logged so the test can assert what Pi actually sent (wakes, evidence, privacy).
import { appendFileSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";

const dir = process.env.E2E_DIR!;
const zero = { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };

function next() {
  const file = `${dir}/main.json`;
  const queue = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : [];
  const reply = queue.shift() ?? { text: "ack" };
  writeFileSync(file, JSON.stringify(queue));
  return reply;
}

export default function (pi: any) {
  pi.registerProvider("script", {
    baseUrl: "http://127.0.0.1:9",
    apiKey: "fixture",
    api: "script-api",
    models: [{
      id: "main", name: "main", reasoning: true, input: ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 200000, maxTokens: 8000,
    }],
    streamSimple(model: any, context: any) {
      const s = createAssistantMessageEventStream();
      const text = JSON.stringify(context.messages);
      appendFileSync(`${dir}/main.log`, JSON.stringify({ messages: text, system: context.systemPrompt ?? null }) + "\n");
      const reply = next();
      const call = reply.tool ?? (reply.code && { name: "codemode", arguments: { code: reply.code } });
      const msg: any = {
        role: "assistant", api: model.api, provider: model.provider, model: model.id, usage: zero, timestamp: Date.now(),
        content: call
          ? [{ type: "toolCall", id: "c" + Date.now() + Math.random(), ...call }]
          : [{ type: "text", text: reply.text }],
        stopReason: call ? "toolUse" : "stop",
      };
      queueMicrotask(() => {
        s.push({ type: "start", partial: msg });
        s.push({ type: "done", reason: msg.stopReason, message: msg });
        s.end();
      });
      return s;
    },
  });
  // Hold a manual compaction open while a result becomes ready.
  pi.on("session_before_compact", async (e: any) => {
    appendFileSync(`${dir}/compactions.log`, "compact\n");
    while (existsSync(`${dir}/slow-compaction`)) await new Promise((r) => setTimeout(r, 50));
    return { compaction: { summary: "scripted summary", tokensBefore: e.preparation.tokensBefore, firstKeptEntryId: e.preparation.firstKeptEntryId } };
  });
  // Simulates another extension that stops the run at settlement even though a notice was appended.
  if (process.env.E2E_VETO)
    pi.on("agent_before_settle", (e: any) =>
      e.entries.some((x: any) => x.customType === "pi-background:notice:v1") ? { continue: false } : undefined);
  // RPC mode has no built-in /reload; this performs the same runtime reload the TUI command does.
  pi.registerCommand("e2e-reload", { description: "Reload the runtime", handler: async (_a: string, ctx: any) => ctx.reload() });
  pi.registerTool({
    name: "ticket_status",
    label: "Ticket status",
    description: "Read the fixture ticket state.",
    parameters: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
    async execute(_id: string, p: any) {
      const state = existsSync(`${dir}/ticket-${p.id}`) ? readFileSync(`${dir}/ticket-${p.id}`, "utf8") : "open";
      appendFileSync(`${dir}/ticket.log`, state + "\n");
      return { content: [{ type: "text", text: JSON.stringify({ id: p.id, state }) }], structuredContent: { id: p.id, state }, details: {} };
    },
  });
}
