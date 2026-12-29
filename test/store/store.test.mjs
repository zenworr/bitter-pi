import assert from "node:assert/strict";
import activate from "../../extensions/store.ts";
import { test } from "node:test";

test("store_keys reads each entry on the branch once", async () => {
  let tool;
  activate({ on() {}, registerTool: registered => { tool = registered; }, events: { emit() {} } });
  const length = 5000, entries = new Map(), expected = new Map();
  for (let i = 0; i < length; i++) {
    const key = `key-${i % 70}`, write = i % 10 === 0;
    if (write) expected.set(key, key.length + String(i).length);
    entries.set(String(i), { id: String(i), parentId: i ? String(i - 1) : null, type: "custom",
      customType: write ? "codemode-store" : "other", data: { set: { [key]: i }, delete: [] } });
  }
  let reads = 0;
  const read = id => { reads++; return entries.get(id); };
  const branch = () => { reads += length; return [...entries.values()]; };
  const ctx = { sessionManager: { getSessionId: () => "root", getLeafEntry: () => read(String(length - 1)), getEntry: read, getBranch: branch, getEntries: branch } };
  for (let i = 0; i < 3; i++) {
    reads = 0;
    const { structuredContent } = await tool.execute("id", {}, undefined, undefined, ctx);
    assert.deepEqual(structuredContent, Array.from(expected, ([key, chars]) => ({ key, chars })));
    assert(reads <= length * 1.05, `${reads} reads for ${length} entries`);
  }
});

test("store_keys lists only current-branch keys and their JSON storage cost", async () => {
  const tools = [], events = [];
  await activate({ on() {}, registerTool: tool => tools.push(tool), events: { emit: (...event) => events.push(event) } });
  assert.deepEqual(events, []);
  assert.deepEqual(tools.map(tool => tool.name), ["store_keys"]);
  const [tool] = tools;
  assert.equal(tool.exposure, "codemode");
  assert.match(tool.description, /this branch.*excludes changes in the current script/i);
  assert.match(tool.description, /survive compaction and resume/i);
  assert.match(tool.description, /direct listings.*JSONL path and count until run end/i);
  assert.deepEqual(tool.parameters.properties, {});
  assert.equal(tool.outputSchema.type, "array");

  const entry = (set, deleted = []) => ({ type: "custom", customType: "codemode-store", data: { set, delete: deleted } });
  const entries = new Map();
  let leaf;
  function append(...writes) {
    for (const write of writes) {
      leaf = { ...write, id: String(entries.size), parentId: leaf?.id ?? null };
      entries.set(leaf.id, leaf);
    }
    return leaf;
  }
  const ctx = { sessionManager: { getSessionId: () => "root", getLeafEntry: () => leaf, getEntry: id => entries.get(id) } };
  async function check(expected) {
    const result = await tool.execute("id", {}, undefined, undefined, ctx);
    assert.deepEqual(result.structuredContent, expected);
    assert.deepEqual(events.splice(0), [["bitter-pi:store:listed", { sessionId: "root", count: expected.length }]]);
    assert.doesNotMatch(JSON.stringify(result), /PRIVATE/);
  }
  await check([]);
  const value = { nested: ["PRIVATE\n🌱", null] };
  const fork = append(entry({ "🔑": 0, gone: "PRIVATE" }));
  append({ type: "compaction" });
  await check([{ key: "🔑", chars: 3 }, { key: "gone", chars: 13 }]);
  append(entry({ "🔑": value }, ["gone"]), { ...entry({ unrelated: 1 }), customType: "other" },
    { type: "custom", customType: "codemode-store" }, entry("invalid"), entry({ bad: true }, [1]));
  await check([{ key: "🔑", chars: 2 + JSON.stringify(value).length }]);
  leaf = fork;
  append(entry({ b: null, "🔑": 12 }, ["gone"]), entry({ bad: true }, ["b", 1]));
  await check([{ key: "🔑", chars: 4 }, { key: "b", chars: 5 }]);
  append(entry({ "🔑": "\n" }, ["🔑"]));
  await check([{ key: "b", chars: 5 }, { key: "🔑", chars: 6 }]);
  leaf = undefined;
  await check([]);
  append(entry({ ["__proto__"]: false }), entry([true]));
  await check([{ key: "__proto__", chars: 14 }, { key: "0", chars: 5 }]);

  const cancelled = { get sessionManager() { throw Error("read the session after cancellation"); } };
  await assert.rejects(tool.execute("id", {}, AbortSignal.abort(), undefined, cancelled), { name: "AbortError" });
  assert.deepEqual(events, []);
});
