import test from "node:test";
import assert from "node:assert/strict";
import { stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import extension from "../../extensions/jobs.ts";
import { renderers } from "../../src/jobs/render.cjs";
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
    ["exit", "Preview shortened; job_read returns more.", "[dim]?"],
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
  const tool = tools["job_" + key];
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
  assert.equal(card("run", run, value), "↗ Verify · wake on exit");
  assert.equal(card("run", { command: run.command }, value), "↗ Job · wake on exit");
  assert.equal(card("run", run, value, { expanded: true }),
    'job_run\ncommand: ' + run.command + '\nlabel: Verify\nwakeOnExit: true\n↗ Verify · wake on exit\n' + JSON.stringify(value));
  const watch = { tool: "build", args: { target: "all" }, filter: ".ok", label: "Check" };
  assert.equal(card("watch", watch, { id: job.id }), "◉ Check · every 60s");
  assert.equal(card("watch", { ...watch, label: undefined }, { id: job.id }), "◉ build · every 60s");
  assert.match(card("watch", watch, { id: job.id }, { expanded: true }), /args: {"target":"all"}\nfilter: \.ok/);
  assert.equal(card("list", {}, { items: [job] }), "1 activity");
  assert.equal(card("cancel", { id: job.id }, { id: job.id, kind: "watch", changed: true, state: "cancelled" }), "○ Watch · cancelled");
});

const live = { id: "job_opaque", kind: "job", label: "Verify", state: "running" };
const read = (v, args = {}, options) => card("read", { id: v.id, ...args }, v, options);

test("collapsed job rows reuse only the last width and respect invalidation", () => {
  const result = sdkResult(JSON.stringify({ ...live, label: "Verify dashboard layout" }));
  const row = tools.job_read.renderResult(result, {}, plain, { args: {}, state: {} });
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
    "✓ Verify · exit 0 · 1:02 · 1.5 KiB");
  const done = { ...live, state: "finished", reason: "exit", exitCode: 1, durationMs: 3500, cursor: 500, output: "界" };
  assert.equal(read(done, { view: "new" }), "✗ Verify · exit 1 · 0:03 · 500 B · +3 B");
  assert.equal(read({ ...done, output: "" }, { view: "new" }), "✗ Verify · exit 1 · 0:03 · 500 B · no new output");
  assert.equal(read({ ...done, truncated: true }, { view: "new" }), "✗ Verify · exit 1 · 0:03 · 500 B · truncated");
  assert.equal(read({ ...done, truncated: true }, { cursor: 125 }), "✗ Verify · exit 1 · 0:03 · 500 B · +375 B · truncated");
  assert.equal(read({ ...done, output: "" }, { cursor: 500 }), "✗ Verify · exit 1 · 0:03 · 500 B · no new output");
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
  assert.equal(read(job), "✓ Verify · exit 0");
  assert.equal(read({ ...job, source: "poll", outcome: "tool_error", evidence: "secret" }), "✗ Verify · tool error");
  assert.equal(read({ ...job, error: "delivery failed" }), "✗ Verify · exit 0 · delivery failed");
  assert.equal(read({ ...job, error: "Verify failed" }), "✗ Verify · exit 0 · error");
  assert.equal(read({ ...job, error: "failed: " + job.id }), "✗ Verify · exit 0 · error");
  assert.equal(read({ ...live, output: "error: panic" }), "▶ Verify");
  assert.equal(read({ ...live, reason: "exit", exitCode: null }), "? Verify · exited");
  assert.equal(read({ id: job.id, kind: "watch", state: "waiting" }), "◉ Watch · waiting");
  assert.equal(read({ ...job, kind: "watch", state: "cancelled" }), "○ Verify · cancelled");
  assert.notEqual(tools.job_read.annotations?.readOnlyHint, true);
  assert.equal(read(live, {}, { isError: true }), "✗ Read · failed");
  assert.equal(read(live, {}, { isError: true, expanded: true }),
    'job_read\nid: job_opaque\n✗ Read · failed\nResult\n' + JSON.stringify(live));
});

test("bounded content fallback prefers structured results and leaves unknown output for expansion", () => {
  const big = JSON.stringify({ ...job, output: "界".repeat(18000) });
  assert.equal(read(job, {}, { result: sdkResult(big) }), "? Read");
  assert.equal(read(job, {}, { result: sdkResult("not JSON") }), "? Read");
  assert.equal(read(job, {}, { result: { ...sdkResult(JSON.stringify(job)), structuredContent: live } }), "▶ Verify");
});

test("waits start at execution, tick on redraw only, and never turn a wait into a job timeout", t => {
  t.mock.timers.enable({ apis: ["Date"], now: 10000 });
  const args = { id: live.id, waitSeconds: 30 }, state = {};
  const ctx = { args, state, isPartial: true, argsComplete: true, invalidate: assert.fail };
  const render = () => ctx.lastComponent = tools.job_read.renderCall(args, plain, ctx);
  assert.deepEqual(render().render(80), ["… Read"]);
  t.mock.timers.tick(25000);
  ctx.executionStarted = true;
  const pending = render(), lines = pending.render(80);
  assert.deepEqual(lines, ["… Read · wait 0:30 left"]);
  assert.equal(render(), pending);
  t.mock.timers.tick(950);
  assert.equal(pending.render(80), lines);
  t.mock.timers.tick(1100);
  assert.deepEqual(pending.render(80), ["… Read · wait 0:28 left"]);
  ctx.expanded = true;
  assert.match(render().render(80)[0], /wait 0:28 left/);
  t.mock.timers.tick(30000);
  ctx.expanded = false;
  assert.deepEqual(render().render(80), ["… Read · wait 0:00 left"]);
  ctx.isPartial = false;
  assert.deepEqual(render().render(80), []);
  const done = tools.job_read.renderResult(sdkResult(JSON.stringify(live)), {}, plain, ctx);
  const frozen = done.render(80);
  assert.deepEqual(frozen, ["▶ Verify · wait elapsed"]);
  t.mock.timers.tick(90000);
  assert.equal(done.render(80), frozen);
  assert.doesNotMatch(read({ ...live, state: "finished", reason: "exit", exitCode: 0 }, args), /wait|timeout/);
});

test("live status and exit watch take one frozen snapshot of the actual independent deadlines", t => {
  t.mock.timers.enable({ apis: ["Date"], now: 10000 });
  let lookups = 0;
  const meta = { label: "Verify", state: "running", deadlineAt: 70000, wake: "waiting", watchDeadline: 24000 };
  const tool = renderers("read", () => { lookups++; return { ...meta }; });
  const ctx = { state: {}, args: { id: live.id, view: "status" }, executionStarted: true };
  const result = sdkResult(JSON.stringify({ ...live, label: undefined, startedAt: 5000 }));
  const draw = expanded => ctx.lastComponent = tool.renderResult({ ...result }, { expanded }, plain, ctx);
  const first = draw(true);
  assert.equal(draw(true), first);
  t.mock.timers.tick(3000);
  meta.label = "Changed";
  const frozen = draw(false);
  assert.deepEqual(frozen.render(100), ["▶ Verify · 0:05 · job 1:00 left · watch 0:14 left"]);
  assert.equal(lookups, 1);
  assert.equal(draw(false), frozen);
  const watch = renderers("watch", () => ({ label: "Original", state: "waiting", deadlineAt: 24000 }));
  const args = { jobId: live.id, label: "Ignored", timeoutSeconds: 999 };
  const id = { id: job.id };
  assert.deepEqual(watch.renderResult(sdkResult(JSON.stringify(id)), {}, plain, { args, state: {}, executionStarted: true }).render(80),
    ["◉ Original · on exit · watch 0:11 left"]);
  assert.equal(card("watch", args, id), "◉ Ignored · on exit");
  assert.equal(read({ ...live, deadlineAt: 70000 }), "▶ Verify");
  assert.equal(card("run", { command: "SECRET", timeoutSeconds: 120 }, { id: live.id }), "↗ Job · job limit 2:00");
});

test("job timeout, independent watch timeout, signals, unsent wakes and paged lists stay distinct", () => {
  const watch = { ...job, kind: "watch", linkedJobId: live.id, outcome: "timeout", state: "ready" };
  assert.equal(read({ ...watch, evidence: "" }), "◷ Verify · watch timed out · wake pending");
  assert.equal(read({ ...watch, evidence: '{"reason":"timeout","signal":"SIGKILL"}' }), "◷ Verify · job timed out · wake pending");
  assert.equal(read({ ...live, state: "finished", signal: "SIGTERM", reason: "signal" }), "✗ Verify · SIGTERM");
  assert.equal(read({ ...live, state: "finished", reason: "timeout", signal: "SIGKILL" }), "◷ Verify · job timed out");
  const finished = { ...live, state: "finished" };
  assert.equal(card("cancel", {}, { ...finished, changed: false }), "○ Verify · unchanged · finished");
  assert.equal(card("cancel", {}, { ...finished, changed: true }), "○ Verify · wake cancelled · finished");
  const items = [live, watch, watch];
  assert.equal(card("list", {}, { items: [...items, { ...live, state: "finished" }, { ...watch, state: "cancelled" }] }),
    "1 job · 2 watches · 2 finished");
  const id = "job_fa19bc98-0000-4000-8000-000000000000";
  assert.equal(card("run", { command: "SECRET" }, { id }), "↗ Job #fa19bc");
  assert.equal(read({ ...live, id, label: undefined }), "▶ Job #fa19bc");
  assert.equal(card("list", {}, { items, omitted: 7, next: "PRIVATE" }), "1 job · 2 watches · +7 more");
  assert.equal(card("list", {}, { items, warning: "PRIVATE" }), "! Cleanup uncertain · 1 job · 2 watches");
  assert.equal(card("watch", { tool: "build", args: { target: "PRIVATE" }, filter: "PRIVATE" }, {},
    { isError: true, result: sdkResult("invalid: PRIVATE") }), "✗ build · invalid input");
});

test("expansion decodes actual output and evidence once, preserving sanitized paths and diagnostics", t => {
  const evidence = JSON.stringify({ output: "first\n\x1b[31mlast\x1b[0m\u202e", outputFile: "/tmp/full.log", exitCode: 2 });
  const value = { ...job, evidence, evidenceFile: "/tmp/proof", evidenceFileError: "write failed" };
  const result = sdkResult(JSON.stringify(value));
  const ctx = { args: { id: job.id }, state: {} };
  const parse = t.mock.method(JSON, "parse");
  const draw = expanded => ctx.lastComponent = tools.job_read.renderResult({ ...result }, { expanded }, plain, ctx);
  assert.doesNotMatch(draw(false).render(80)[0], /first|full\.log|write failed/);
  const expanded = draw(true);
  const wide = expanded.render(80);
  assert.equal(draw(true), expanded);
  assert.equal(expanded.render(80), wide);
  const all = wide.map(s => s.trimEnd()).join("\n");
  assert.match(all, /Output\nfirst\nlast/);
  assert.match(all, /outputFile: \/tmp\/full.log/);
  assert.match(all, /evidenceFile: \/tmp\/proof/);
  assert.match(all, /write failed/);
  assert.doesNotMatch(all, /\x1b|\u202e/);
  draw(false); draw(true);
  assert.equal(parse.mock.callCount(), 2);
});

test("32 kB snapshots render only 16 payload rows and retain whole UTF-8 characters at the byte cap", () => {
  const value = { ...live, output: "foo\n".repeat(8000), cursor: 32000 };
  const lines = read(value, {}, { expanded: true, width: 80 }).split("\n");
  assert.equal(lines.filter(s => s === "foo").length, 16);
  assert.ok(lines.length <= 28);
  for (const tail of [false, true]) {
    const text = "界".repeat(2000);
    const result = tail ? { ...live, output: text } : { ...job, source: "poll", evidence: text };
    const expanded = stripTerminalSequences(read(result, {}, { expanded: true, width: 400 }));
    assert.equal(expanded.match(/界/gu).length, Math.floor(4096 / 3));
    assert.doesNotMatch(expanded, /�/);
    assert.match(expanded, /Truncated · \/jobs/);
  }
});

test("expanded previews bound lines, bytes and narrow wraps; explicitly expanded arguments stay complete", () => {
  const args = { command: "x".repeat(9000) + "END" };
  assert.match(card("run", args, { id: live.id }, { expanded: true }), /END/);
  for (const payload of ["foo\n".repeat(8000), "界".repeat(14000), "a".repeat(32000)]) {
    const value = { ...live, label: "工👩‍💻\n\u202eTest", output: payload + "END", outputFile: "/tmp/all" };
    for (const width of [0, 1, 2, 8, 24, 80, 320]) {
      const lines = stripTerminalSequences(read(value, {}, { expanded: true, width })).split("\n");
      assert.ok(lines.length < 60, lines.length);
      assert.ok(lines.every(line => visibleWidth(line) <= width));
      if (width >= 24) {
        assert.match(lines.join("\n"), /Truncated · \/jobs/);
        assert.match(lines.join("\n"), /\/tmp\/all/);
        assert.match(lines.join(""), /END/);
      }
    }
  }
  const result = read({ ...job, source: "poll", outcome: "match", evidence: "FIRST\n" + "foo\n".repeat(7000) + "END" }, {}, { expanded: true });
  assert.match(result, /Evidence\nFIRST/);
  assert.doesNotMatch(result, /END/);
});

test("/jobs opens the inspector directly; retry also works before the first inspection", async () => {
  const commands = new Map();
  extension({
    events: { on() {} },
    on() {},
    registerTool() {},
    registerCommand: (name, spec) => commands.set(name, spec),
  });
  assert.deepEqual([...commands.keys()], ["jobs"]);
  const cmd = commands.get("jobs");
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
  let inspected = 0;
  const notices = [];
  const ctx = {
    mode: "tui",
    hasUI: true,
    ui: {
      select: () => assert.fail("unexpected menu"),
      custom: () => {
        inspected++;
      },
      notify: (text) => notices.push(text),
    },
  };
  await cmd.handler("retry", ctx);
  assert.equal(inspected, 0);
  await cmd.handler("", ctx);
  await cmd.handler("status", ctx);
  assert.equal(inspected, 2);
  assert.deepEqual(notices, ["No background results are waiting for delivery"]);
  await cmd.handler("status", { ...ctx, mode: "rpc" });
  assert.equal(notices.at(-1), "No activity on this branch");
  await cmd.handler("status extra", { ...ctx, mode: "rpc" });
  assert.equal(notices.at(-1), "Use /jobs status or /jobs retry");
});
