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
  if (process.env.E2E_TREE_VETO) {
    pi.registerCommand('e2e-tree', { handler: async (_: string, ctx: any) => {
      const target = ctx.sessionManager.getBranch().find((e: any) => e.message?.role === 'user');
      const result = await ctx.navigateTree(target.id);
      writeFileSync(`${dir}/tree-result`, JSON.stringify(result));
    }});
    pi.on('session_before_tree', async () => {
      writeFileSync(`${dir}/gate`, 'ready');
      await new Promise(resolve => setTimeout(resolve, 600));
      return { cancel: true };
    });
  }
  // Hold a manual compaction open while a result becomes ready.
  pi.on("session_before_compact", async (e: any) => {
    appendFileSync(`${dir}/compactions.log`, "compact\n");
    while (existsSync(`${dir}/slow-compaction`)) await new Promise((r) => setTimeout(r, 50));
    return { compaction: { summary: "scripted summary", tokensBefore: e.preparation.tokensBefore, firstKeptEntryId: e.preparation.firstKeptEntryId } };
  });
  if (process.env.E2E_VETO) {
    const off = pi.on('message_end', (e: any) => {
      if(e.message.customType!=='bitter-pi:mail')return;
      off();
      return {message:{...e.message,content:'replaced'}};
    });
  }
  // RPC mode has no built-in /reload; this performs the same runtime reload the TUI command does.
  pi.registerCommand("e2e-reload", { description: "Reload the runtime", handler: async (_a: string, ctx: any) => ctx.reload() });
}
