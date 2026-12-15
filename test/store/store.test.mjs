import assert from "node:assert/strict";
import activate from "../../extensions/store.ts";
import { test } from "node:test";

test("store_keys lists only current-branch keys and their JSON storage cost", async () => {
  const tools = [];
  await activate({ registerTool: tool => tools.push(tool) });
  assert.deepEqual(tools.map(tool => tool.name), ["store_keys"]);
  const [tool] = tools;
  assert.equal(tool.exposure, "codemode");
  assert.deepEqual(tool.parameters.properties, {});
  assert.equal(tool.outputSchema.type, "array");

  const entry = (set, deleted = []) => ({ type: "custom", customType: "codemode-store", data: { set, delete: deleted } });
  const branch = [];
  const ctx = { sessionManager: { getBranch: () => branch } };
  async function check(expected) {
    const result = await tool.execute("id", {}, undefined, undefined, ctx);
    assert.deepEqual(result.structuredContent, expected);
    assert.doesNotMatch(JSON.stringify(result), /PRIVATE/);
  }
  await check([]);
  const value = { nested: ["PRIVATE\n🌱", null] };
  branch.push(entry({ "🔑": 0, gone: "PRIVATE" }), entry({ "🔑": value }, ["gone"]),
    { ...entry({ unrelated: 1 }), customType: "other" }, entry("invalid"), entry({ bad: true }, [1]));
  await check([{ key: "🔑", chars: 2 + JSON.stringify(value).length }]);
  branch.splice(0, branch.length, entry({ ["__proto__"]: false }));
  await check([{ key: "__proto__", chars: 14 }]);
});
