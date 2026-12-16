import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

export default function (pi: ExtensionAPI) {
  pi.registerTool({
    name: "store_keys",
    exposure: "codemode",
    label: "Code Mode store",
    description: "Lists committed Code Mode keys on this branch, not their values. The chars field counts characters in the key plus its JSON-encoded value. Changes from the current script are not yet included. Stored values survive compaction and resume. load(key) reads a value; store(key, undefined) deletes it.",
    parameters: Type.Object({}),
    outputSchema: Type.Array(Type.Object({ key: Type.String(), chars: Type.Integer() })),
    annotations: { readOnlyHint: true },
    async execute(_call, _args, _signal, _update, ctx) {
      const values = new Map<string, unknown>();
      for (const entry of ctx.sessionManager.getBranch()) {
        if (entry.type !== "custom" || entry.customType !== "codemode-store") continue;
        const data = entry.data as { set: Record<string, unknown>; delete: string[] };
        if (!data?.set || typeof data.set !== "object" || !Array.isArray(data.delete) ||
            !data.delete.every(key => typeof key === "string")) continue;
        for (const key of data.delete) values.delete(key);
        for (const [key, value] of Object.entries(data.set)) values.set(key, value);
      }
      const structuredContent = Array.from(values, ([key, value]) => ({ key, chars: key.length + JSON.stringify(value).length }));
      return { content: [], details: {}, structuredContent };
    },
  });
}
