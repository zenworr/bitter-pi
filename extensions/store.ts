import { DEFAULT_MAX_BYTES, type CodemodeStoreEntryData, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { onSessionClose } from "../src/shared/session-close.ts";
import { snapshots } from "../src/shared/snapshots.cjs";

export default function (pi: ExtensionAPI) {
  const files = snapshots('store');
  onSessionClose(pi, files.reset);
  pi.on('session_tree', files.reset);
  pi.on('agent_settled', files.reset);
  // Code Mode reads structuredContent directly. Only direct calls need a text listing or a file.
  const nested = new WeakSet<object>();
  pi.on('tool_call', e => {
    if (e.toolName === 'store_keys' && e.parentToolCallId !== undefined) nested.add(e.input);
  });
  pi.registerTool({
    name: "store_keys",
    exposure: "codemode",
    label: "Code Mode store",
    description: "List Code Mode keys and sizes on this branch without loading values. The list excludes changes in the current script. " +
      "Values survive compaction and resume. load(key) reads a value and store(key, undefined) deletes it. " +
      "Each entry has a key and chars, the combined length of the key and JSON-encoded value. Large direct listings return a JSONL path and count until run end.",
    parameters: Type.Object({}),
    outputSchema: Type.Array(Type.Object({ key: Type.String(), chars: Type.Integer() })),
    annotations: { readOnlyHint: true },
    async execute(_call, args, signal, _update, ctx) {
      signal?.throwIfAborted();
      // Walk back without copying the entire branch, then replay writes in commit order.
      const writes: CodemodeStoreEntryData[] = [];
      const session = ctx.sessionManager;
      for (let e = session.getLeafEntry(); e; e = e.parentId ? session.getEntry(e.parentId) : undefined) {
        if (e.type === "custom" && e.customType === "codemode-store") writes.push(e.data as CodemodeStoreEntryData);
      }
      const values = new Map<string, unknown>();
      for (const data of writes.reverse()) {
        if (!data?.set || typeof data.set !== "object" || !Array.isArray(data.delete) ||
            !data.delete.every(key => typeof key === "string")) continue;
        for (const key of data.delete) values.delete(key);
        for (const key of Object.keys(data.set)) values.set(key, data.set[key]);
      }
      const structuredContent = Array.from(values, ([key, value]) => ({ key, chars: key.length + JSON.stringify(value).length }));
      let text = nested.delete(args) ? '' : JSON.stringify(structuredContent);
      if (Buffer.byteLength(text) > DEFAULT_MAX_BYTES) {
        const file = await files.write(structuredContent, signal);
        text = JSON.stringify({ ...file, preview: structuredContent.slice(0, 5) });
        if (Buffer.byteLength(text) > DEFAULT_MAX_BYTES) text = JSON.stringify(file);
      }
      pi.events.emit("bitter-pi:store:listed", { sessionId: session.getSessionId(), count: structuredContent.length });
      return { content: text ? [{ type: "text", text }] : [], details: {}, structuredContent };
    },
  });
}
