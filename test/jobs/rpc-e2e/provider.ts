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
  if (process.env.E2E_STATUS || process.env.E2E_VETO)
    pi.events.on("pi-background:status:changed:v1", (s: any) => {
      writeFileSync(`${dir}/status.json`, JSON.stringify(s));
      if (s.counts.readyNotices) writeFileSync(`${dir}/ready-${s.counts.readyNotices}`, "");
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
      while (!existsSync(`${dir}/ready-1`)) await new Promise((r) => setTimeout(r, 25));
    });
    const veto = (e: any) => {
      if (!e.entries.some((x: any) => x.customType === "pi-background:notice:v1")) return;
      appendFileSync(`${dir}/veto.log`, e.type + "\n");
      return { continue: false };
    };
    pi.on("turn_end", veto);
    pi.on("agent_before_settle", veto);
  }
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
