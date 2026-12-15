import test from "node:test";
import assert from "node:assert/strict";
import { stripTerminalSequences } from "@earendil-works/pi-tui";
import extension from "../../extensions/jobs.ts";
import { delivery } from "../../src/jobs/notices.cjs";

const tools = {}, plain = { fg: (_, s) => s };
let render;
extension({
  events: { on() {} }, on() {}, registerCommand() {},
  registerTool(tool) { tools[tool.name] = tool; },
  registerMessageRenderer(_, fn) { render = fn; },
});
const job = { id: "watch_opaque", label: "Verify", source: "job", outcome: "exit", evidence: '{"exitCode":0}' };
const notice = (...rows) => ({ content: ["header", ...rows.map(row => JSON.stringify(row))].join("\n") });
const view = (message, expanded = false, theme = plain) =>
  render(message, { expanded }, theme).render(160).map(s => s.trimEnd()).join("\n");

test("compact wakes color only the mark by outcome and keep the label on one line", () => {
  const theme = { fg: (color, s) => `[${color}]${s}` };
  for (const [outcome, evidence, mark] of [
    ["exit", '{"exitCode":0,"signal":null}', "[success]✓"],
    ["exit", '{"exitCode":1}', "[error]✗"],
    ["exit", '{"exitCode":null,"signal":"SIGTERM"}', "[error]✗"],
    ["timeout", '{"signal":"SIGKILL"}', "[warning]◷"],
    ["cancelled", '{"signal":"SIGKILL"}', "[muted]○"],
    ["match", '{"exitCode":1}', "[accent]◆"],
    ["exit", '{"exitCode":null}', "[dim]?"],
    ["exit", "Preview shortened; background_read returns more.", "[dim]?"],
    ["other", job.evidence, "[dim]?"],
  ]) {
    const row = { ...job, outcome, evidence, label: " \x1b[31mVerify\x1b[0m\n build " };
    assert.equal(view(notice(row), false, theme), `${mark} [muted]Verify build`);
  }
  for (const outcome of ["signal", "start_error", "cleanup_error", "check_error", "tool_error"])
    assert.equal(view(notice({ ...job, outcome })), "✗ Verify");
  assert.equal(view(notice({ source: "poll", outcome: "match", evidence: "false" })), "◆ poll");
  assert.equal(view({ content: "header\ninvalid" }), "? Background");
});

test("real shortened job evidence retains exit metadata; expanded notices keep the raw payload", (t) => {
  const jobId = "job_opaque";
  const evidence = JSON.stringify({ jobId, exitCode: 7, signal: null, reason: "exit", output: "x".repeat(60000) });
  const handlers = {};
  const d = delivery({ on(k, fn) { handlers[k] = fn; return () => delete handlers[k]; } }, () => ({}),
    () => [{ ...job, jobId, evidence, durationMs: 65321 }], () => {}, () => {});
  t.after(() => d.reset());
  d.watch();
  const [message] = handlers.agent_before_settle({ outcome: "completed", entries: [] }).entries;
  assert.match(message.content, /outputEnd/);
  assert.equal(view(message), "✗ Verify · 1:05");
  assert.doesNotMatch(message.content, /durationMs/);
  const original = notice(job);
  assert.equal(view(original), "✓ Verify");
  assert.equal(view(original, true), original.content);
});

test("compact batches count outcomes, with problems first", () => {
  assert.equal(view(notice(...Array(50).fill(job))), "✓ 50 background results");
  const mixed = notice(job, job, { ...job, outcome: "match" }, { ...job, outcome: "tool_error" }, {});
  mixed.details = { durationMs: 60000 };
  assert.equal(view(mixed), "✗ 1  ? 1  ◆ 1  ✓ 2 · 5 background results");
});

// Like ToolExecutionComponent: the slots share args/state, not components.
// Real Pi omits structuredContent even for tools declaring an output schema.
const sdkResult = text => ({ content: [{ type: "text", text }], details: {} });
function card(key, args, value, options = {}) {
  const tool = tools["background_" + key];
  const { expanded = false, isPartial = false, width = 300, result = sdkResult(JSON.stringify(value)) } = options;
  const ctx = { args, state: {}, expanded, isPartial, isError: false, ...options };
  const call = tool.renderCall(args, plain, ctx);
  const response = tool.renderResult(result, { expanded, isPartial }, plain, ctx);
  return [...call.render(width), ...response.render(width)].map(s => s.trimEnd()).join("\n");
}

test("one compact row replaces the pending call; expansion keeps raw arguments and result JSON", () => {
  const run = { command: 'printf "hello"\nexit 7', label: "Verify", wakeOnExit: true };
  const value = { id: "job_opaque", watchId: "watch_opaque" };
  assert.equal(card("run", run, value, { isPartial: true }), "… Verify");
  assert.equal(card("run", run, value), "↗ Verify");
  assert.equal(card("run", { command: run.command }, value), "↗ Job");
  assert.equal(card("run", run, value, { expanded: true }),
    'background_run\ncommand: ' + run.command + '\nlabel: Verify\nwakeOnExit: true\n' + JSON.stringify(value));
  const watch = { tool: "build", args: { target: "all" }, filter: ".ok", label: "Check" };
  assert.equal(card("watch", watch, { id: job.id }), "◉ Check");
  assert.equal(card("watch", { ...watch, label: undefined }, { id: job.id }), "◉ build");
  assert.match(card("watch", watch, { id: job.id }, { expanded: true }), /args: {"target":"all"}\nfilter: \.ok/);
  assert.equal(card("list", {}, { items: [job] }), "1 activity");
  assert.equal(card("cancel", { id: job.id }, { id: job.id, kind: "watch", changed: true, state: "cancelled" }), "○ Watch · cancelled");
});

const live = { id: "job_opaque", kind: "job", label: "Verify", state: "running" };
const read = (v, args = {}, options) => card("read", { id: v.id, ...args }, v, options);

test("collapsed job rows reuse only the last width and respect invalidation", () => {
  const result = sdkResult(JSON.stringify({ ...live, label: "Verify dashboard layout" }));
  const row = tools.background_read.renderResult(result, {}, plain, { args: {}, state: {} });
  const wide = row.render(80);
  assert.equal(row.render(80), wide);
  assert.notDeepEqual(row.render(12), wide);
  assert.notEqual(row.render(80), wide);
  assert.deepEqual(row.render(80), wide);
  const again = row.render(80);
  row.invalidate();
  assert.notEqual(row.render(80), again);
  assert.deepEqual(row.render(80), wide);
});

test("read snapshots use job time and byte metadata, not tool latency or preview length", () => {
  const status = { ...live, startedAt: 1000, bytes: 1536 };
  assert.equal(read(status, { view: "status" }, { durationMs: 90000 }), "▶ Verify · 1.5 KiB");
  assert.equal(read({ ...status, endedAt: 63000, state: "finished", reason: "exit", exitCode: 0 }, { view: "status" }),
    "✓ Verify · 1:02 · 1.5 KiB");
  const done = { ...live, state: "finished", reason: "exit", exitCode: 1, durationMs: 3500, cursor: 500, output: "界" };
  assert.equal(read(done, { view: "new" }), "✗ Verify · 0:03 · 500 B · +3 B");
  assert.equal(read({ ...done, output: "" }, { view: "new" }), "✗ Verify · 0:03 · 500 B · no new output");
  assert.equal(read({ ...done, truncated: true }, { view: "new" }), "✗ Verify · 0:03 · 500 B");
  assert.equal(read({ ...done, truncated: true }, { cursor: 125 }), "✗ Verify · 0:03 · 500 B · +375 B");
  assert.equal(read({ ...done, output: "" }, { cursor: 500 }), "✗ Verify · 0:03 · 500 B · no new output");
  const narrow = read({ ...live, label: "a".repeat(5000), cursor: 0 }, {}, { width: 20 });
  assert.equal(stripTerminalSequences(narrow), "▶ aaaaaaaaaaa… · 0 B");
});

test("live elapsed time freezes at the first result and is never invented on replay", t => {
  t.mock.timers.enable({ apis: ["Date"], now: 67000 });
  const ctx = { executionStarted: true, state: {} }, v = { ...live, startedAt: 5000 };
  read(v, {}, { ...ctx, expanded: true });
  t.mock.timers.tick(10000);
  assert.equal(read(v, {}, ctx), "▶ Verify · 1:02");
  assert.equal(read(v), "▶ Verify");
});

test("only explicit diagnostics, never guessed outcomes or arbitrary output", () => {
  assert.equal(read(job), "✓ Verify");
  assert.equal(read({ ...job, source: "poll", outcome: "tool_error", evidence: "secret" }), "✗ Verify");
  assert.equal(read({ ...job, error: "delivery failed" }), "✗ Verify · delivery failed");
  assert.equal(read({ ...job, error: "Verify failed" }), "✗ Verify");
  assert.equal(read({ ...job, error: "failed: " + job.id }), "✗ Verify");
  assert.equal(read({ ...live, output: "error: panic" }), "▶ Verify");
  assert.equal(read({ ...live, reason: "exit", exitCode: null }), "? Verify");
  assert.equal(read({ id: job.id, kind: "watch", state: "waiting" }), "◉ Watch");
  assert.equal(read({ ...job, kind: "watch", state: "cancelled" }), "○ Verify");
  assert.notEqual(tools.background_read.annotations?.readOnlyHint, true);
  assert.equal(read(live, {}, { isError: true }), "✗ Read");
  assert.equal(read(live, {}, { isError: true, expanded: true }),
    'background_read\nid: job_opaque\n' + JSON.stringify(live));
});

test("bounded content fallback prefers structured results and leaves unknown output for expansion", () => {
  const big = JSON.stringify({ ...job, output: "界".repeat(18000) });
  assert.equal(read(job, {}, { result: sdkResult(big) }), "? Read");
  assert.equal(read(job, {}, { result: sdkResult("not JSON") }), "? Read");
  assert.equal(read(job, {}, { result: { ...sdkResult(JSON.stringify(job)), structuredContent: live } }), "▶ Verify");
});

test("background menu and direct commands share status and retry actions", async () => {
  const commands = new Map();
  extension({
    events: { on() {} },
    on() {},
    registerTool() {},
    registerCommand: (name, spec) => commands.set(name, spec),
  });
  const cmd = commands.get("background");
  assert.deepEqual(
    cmd.getArgumentCompletions("s").map((a) => a.value),
    ["status"],
  );
  assert.deepEqual(
    cmd.getArgumentCompletions("").map((a) => a.value),
    ["status", "retry"],
  );
  // A complete subcommand must not keep a completion open; Pi would apply it instead of running.
  assert.equal(cmd.getArgumentCompletions("status"), null);
  assert.equal(cmd.getArgumentCompletions("retry"), null);
  let choice,
    inspected = 0;
  const prompts = [], notices = [];
  const ctx = {
    mode: "tui",
    hasUI: true,
    ui: {
      select: (title, items) => {
        prompts.push(title);
        if (title === "Background") return items[choice];
      },
      custom: () => {
        inspected++;
      },
      notify: (text) => notices.push(text),
    },
  };
  await cmd.handler("", ctx); // dismiss menu
  assert.equal(inspected, 0);
  choice = 0;
  await cmd.handler("", ctx);
  await cmd.handler("status", ctx);
  assert.equal(inspected, 2);
  choice = 1;
  await cmd.handler("", ctx);
  await cmd.handler("retry", ctx);
  assert.equal(inspected, 2);
  assert.deepEqual(prompts, ["Background", "Background", "Background"]);
  assert.deepEqual(notices, Array(2).fill("No background results are waiting for delivery"));
  await cmd.handler("status extra", { ...ctx, mode: "rpc" });
  assert.equal(notices.at(-1), "Use /background status or /background retry");
});
