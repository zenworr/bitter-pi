import test from "node:test";
import assert from "node:assert/strict";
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
    () => [{ ...job, jobId, evidence }], () => {}, () => {});
  t.after(() => d.reset());
  d.watch();
  const [message] = handlers.agent_before_settle({ outcome: "completed", entries: [] }).entries;
  assert.match(message.content, /outputEnd/);
  assert.equal(view(message), "✗ Verify");
  const original = notice(job);
  assert.equal(view(original), "✓ Verify");
  assert.equal(view(original, true), original.content);
});

test("compact batches count outcomes, with problems first", () => {
  assert.equal(view(notice(...Array(50).fill(job))), "✓ 50 background results");
  const mixed = notice(job, job, { ...job, outcome: "match" }, { ...job, outcome: "tool_error" }, {});
  assert.equal(view(mixed), "✗ 1  ? 1  ◆ 1  ✓ 2 · 5 background results");
});

// ToolExecutionComponent omits structuredContent even for tools declaring an output schema.
const sdkResult = text => ({ content: [{ type: "text", text }], details: {} });
const collapsed = { expanded: false, isPartial: false };

test("Pi's content-only tool results show icons only for known outcomes", () => {
  const value = { id: "job_opaque", kind: "job", state: "finished", label: "Verify", reason: "exit", exitCode: 1, output: "details" };
  const text = JSON.stringify(value);
  const read = (options = collapsed, context = {}) => tools.background_read.renderResult(sdkResult(text), options, plain, context);
  const compact = read();
  assert.equal(compact.render(40)[0].trim(), "✗ Verify");
  assert.equal(read({ ...collapsed, expanded: true }, { lastComponent: compact }).render(160)[0].trim(), text);
  assert.equal(read(collapsed, { isError: true }).render(160)[0].trim(), text);
  assert.equal(read({ ...collapsed, isPartial: true }).render(160)[0].trim(), text);
  const summary = (tool, data) => tools[tool].renderResult(sdkResult(JSON.stringify(data)), collapsed, plain,
    { isError: false }).render(160)[0].trim();
  assert.equal(summary("background_read", job), "✓ Verify");
  assert.equal(summary("background_read", { ...value, exitCode: null }), "? Verify");
  assert.equal(summary("background_read", { id: "j", state: "running" }), "running · j");
  assert.equal(summary("background_read", { id: "j" }), '{"id":"j"}');
  assert.equal(summary("background_run", { id: "j" }), "registered · j");
  assert.equal(summary("background_cancel", { id: "j", changed: false, state: "finished" }), "finished · j");
  assert.equal(summary("background_list", { items: [job] }), "1 activity");
});

test("tool fallback respects the byte cap and prefers structured content", () => {
  const render = result => tools.background_read.renderResult(result, collapsed, plain, { isError: false }).render(80)[0].trim();
  assert.equal(render(sdkResult("not JSON")), "not JSON");
  const big = JSON.stringify({ ...job, output: "界".repeat(18000) });
  assert.match(render(sdkResult(big)), /^\{"id"/);
  assert.equal(render({ ...sdkResult(JSON.stringify(job)), structuredContent: { id: "j", state: "running" } }), "running · j");
});

test("structured status tools keep states readable", () => {
  const summary = (tool, structuredContent) => tools[tool].renderResult({ structuredContent },
    { expanded: false }, plain, {}).render(100).map(s => s.trim());
  const live = summary("background_read", { id: "j", state: "running", label: "a".repeat(5000) });
  assert.equal(live.length, 1);
  assert.match(live[0], /^running · a/);
  assert.deepEqual(summary("background_read", { ...job, error: "delivery failed" }), ["✗ Verify"]);
  assert.deepEqual(summary("background_list", { items: [job] }), ["1 activity"]);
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
