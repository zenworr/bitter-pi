import test from "node:test";
import assert from "node:assert/strict";
import { changed, project } from "../src/sample.ts";
import { evaluate } from "../src/manager.ts";

const reader = { tool: "status", args: { id: 42 } };
const inspect = { action: "inspect", ...reader };
const rearm = { action: "rearm", ...reader, note: "pending" };
const finish = { action: "finish", note: "complete" };
const observation = (structuredContent) => ({ result: { structuredContent } });

// Script just the provider boundary. Each step sees exactly the last manager input.
function run(steps, samples = [], options = {}, evidence) {
  const model = { provider: "fixture", id: "manager", contextWindow: 8192 };
  const c = {
    tools: [{ name: "status", parameters: { required: ["id"] } }],
    executeTool: async (tool, args) => {
      assert.deepEqual({ tool, args }, reader);
      const sample = samples.shift();
      if (sample instanceof Error) throw sample;
      return sample;
    },
    modelRegistry: {
      streamSimple(selected, context) {
        assert.equal(selected, model);
        assert.ok(
          Buffer.byteLength(
            context.systemPrompt + JSON.stringify(context.messages),
          ) <=
            2 * model.contextWindow,
        );
        const step = steps.shift();
        assert.ok(step, "unexpected manager request");
        const result =
          typeof step === "function"
            ? step(JSON.parse(context.messages.at(-1).content))
            : step;
        return {
          result: async () => ({
            stopReason: "stop",
            content: [{ type: "text", text: JSON.stringify(result) }],
            ...options,
          }),
        };
      },
    },
  };
  return evaluate({
    c,
    selected: { model, effort: "off" },
    intent: "Watch 42",
    evidence,
    signal: AbortSignal.timeout(5000),
  });
}

test("automatic probes use JSON data, not a generated filter", async () => {
  for (const value of [
    null,
    false,
    0,
    "",
    "null",
    { state: "open", text: "\\(1+1)".repeat(50000) },
  ]) {
    const d = await run(
      [inspect, { ...rearm, baseline: "forged" }],
      [observation(value)],
    );
    assert.equal(d.filter, undefined);
    assert.equal(d.baseline, JSON.stringify(value));
    assert.equal(d.observedNonMatch, true);
    assert.equal(changed(value, d.baseline), "");
    assert.equal(
      changed(value === null ? false : null, d.baseline),
      value === null ? "false" : "null",
    );
    assert.equal(changed("", "null"), '""');
  }
});

test("only successful inspections establish change baselines; errors reach the manager", async () => {
  for (const failure of [
    new Error("denied 42"),
    {
      isError: true,
      result: {
        structuredContent: {},
        content: [{ type: "text", text: "denied 42" }],
      },
    },
  ]) {
    const d = await run(
      [
        inspect,
        inspect,
        ({ error }) => {
          assert.equal(error, "denied 42");
          return { ...rearm, baseline: "forged", observedNonMatch: true };
        },
        ({ error }) => {
          assert.match(error, /successful inspection/);
          return { action: "blocked", note: "denied 42" };
        },
      ],
      [observation("old"), failure],
    );
    assert.equal(d.action, "blocked");
    assert.equal(d.inspection, "denied 42");
  }
});

test("an explicit probe cannot smuggle a baseline or claim a verified nonmatch", async () => {
  const filter = 'select(.state == "failed")';
  const probe = {
    ...rearm,
    filter,
    baseline: "forged",
    observedNonMatch: true,
  };
  const unseen = await run([probe]);
  assert.equal(unseen.observedNonMatch, false);
  assert.equal(unseen.baseline, undefined);
  const d = await run(
    [
      inspect,
      { ...probe, filter: ".state" },
      ({ error }) => {
        assert.match(error, /already matches/);
        return probe;
      },
    ],
    [observation({ state: "open" })],
  );
  assert.equal(d.observedNonMatch, true);
  assert.equal(d.baseline, undefined);
  assert.equal(d.filter, filter);
  assert.equal(
    await project(d.filter, { state: "failed" }, AbortSignal.timeout(5000)),
    '{"state":"failed"}',
  );
});

test("manager schema and escaped inspection pages remain available within the context bound", async () => {
  const payload = '\\"𐀀\n'.repeat(3000);
  let read = "";
  const follow = ({ evidence, ...page }) => {
    const { source, text, next } = evidence ?? page;
    assert.ok(text.isWellFormed());
    read += text;
    return next === undefined
      ? finish
      : { action: "read", source, offset: next };
  };
  const d = await run(
    [
      { action: "read", source: "tool:status" },
      ({ text }) => {
        assert.deepEqual(JSON.parse(text), { required: ["id"] });
        return inspect;
      },
      ...Array(100).fill(follow),
    ],
    [observation(payload)],
  );
  assert.deepEqual(d, { ...finish, inspection: payload });
  assert.equal(read, payload);
});

test("change detection ignores object key order, not array order or changed values", () => {
  const baseline = '[{"a":0,"b":{"x":1,"y":2}},null]';
  const reordered = { b: { y: 2, x: 1 }, a: 0 };
  assert.equal(changed([reordered, null], baseline), "");
  for (const value of [[null, reordered], [{ ...reordered, a: 1 }, null], null])
    assert.equal(changed(value, baseline), JSON.stringify(value));
});

test("only the last inspection can supply missing trigger evidence", async () => {
  const wake = { action: "wake", note: "changed" };
  const value = { state: "failed" };
  const d = await run(
    [inspect, inspect, { ...wake, inspection: "forged" }],
    [observation("first"), observation(value)],
  );
  assert.deepEqual(d, { ...wake, inspection: value });
  assert.deepEqual(await run([inspect, wake], [observation(null)]), {
    ...wake,
    inspection: null,
  });
  assert.deepEqual(
    await run([inspect, wake], [observation(value)], {}, "null"),
    wake,
  );
  assert.deepEqual(await run([{ ...wake, inspection: "forged" }]), wake);
});

test("a subsequent inspection releases the older full inspection source", async () => {
  const d = await run(
    [
      inspect,
      inspect,
      { action: "read", source: "inspection1", offset: 0 },
      ({ error }) => {
        assert.match(error, /Unknown source/);
        return finish;
      },
    ],
    [observation("x".repeat(50000)), observation(false)],
  );
  assert.deepEqual(d, { ...finish, inspection: false });
});

test("a truncated decision cannot commit or cause another provider request", async () => {
  await assert.rejects(
    run([finish], [], { stopReason: "length" }),
    /truncated reply/,
  );
});
