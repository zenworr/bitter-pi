import type { CodemodeStoreEntryData, ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

export default function (pi: ExtensionAPI) {
  pi.registerTool({
    name: "store_keys",
    exposure: "codemode",
    label: "Code Mode store",
    description: "List committed Code Mode store entries on this branch without loading their values. Returns { key, chars } per entry. chars counts the key and its JSON-encoded value. Values survive compaction and resume. Changes in this script are not yet visible. load(key) reads a value; store(key, undefined) deletes it.",
    parameters: Type.Object({}),
    outputSchema: Type.Array(Type.Object({ key: Type.String(), chars: Type.Integer() })),
    annotations: { readOnlyHint: true },
    async execute(_call, _args, signal, _update, ctx) {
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
      pi.events.emit("bitter-pi:store:listed", { sessionId: session.getSessionId(), count: structuredContent.length });
      // Scripts read structuredContent. A direct call, once activated, shows the model only content.
      return { content: [{ type: "text", text: JSON.stringify(structuredContent) }], details: {}, structuredContent };
    },
  });
}
