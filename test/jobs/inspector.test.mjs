import test from "node:test";
import assert from "node:assert/strict";
import { getKeybindings, stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import { inspect } from "../../src/jobs/inspect.ts";

const job = (id, fields) => ({ id, label: id, startedAt: 1000, bytes: 0, state: "running", wake: "off", ...fields });
const keys = { left: "tui.editor.cursorLeft", right: "tui.editor.cursorRight", enter: "tui.select.confirm", esc: "tui.select.cancel", home: "tui.editor.cursorLineStart", end: "tui.editor.cursorLineEnd" };
async function fixture(...items) {
  const terminal = { rows: 24 }, calls = { snapshots: 0, reads: [], stops: [], off: 0, paints: 0, done: 0 };
  let view, change;
  const theme = {
    fg: (color, s) => `\x1b[${({ accent: 36, success: 32, error: 31, warning: 33, dim: 2 })[color] ?? 39}m${s}\x1b[39m`,
    bold: s => `\x1b[1m${s}\x1b[22m`,
  };
  const ctx = {
    sessionManager: { getSessionId: () => "test" },
    ui: { custom(fn) {
      view = fn({ terminal, requestRender: () => calls.paints++ }, theme, { getKeys: id => getKeybindings().getKeys(id), matches: (s, k) => s === k }, () => calls.done++);
      view.focused = true;
    } },
  };
  const find = id => items.find(x => x.id === id);
  const warning = {};
  await inspect(ctx, {
    monitor: open => { calls.monitor = open; },
    inspectItem: find,
    inspectAll() { calls.snapshots++; return { ...warning, items: items.slice() }; },
    warning: () => warning,
    read(p) {
      calls.reads.push(p);
      return find(p.id);
    },
    cancel: ({ id }) => calls.stops.push(id),
  }, { on(name, fn) {
    assert.equal(name, "bitter-pi:jobs:changed");
    change = (sessionId = "test") => fn({ sessionId, busy: true, visibleCount: 0 });
    return () => calls.off++;
  } });
  const draw = (width = 80) => {
    const rows = view.render(width);
    assert(rows.every(r => visibleWidth(r) <= width));
    return rows.map(stripTerminalSequences).join("\n");
  };
  const press = (...seq) => {
    for (const k of seq) view.handleInput(keys[k] ?? (k.length === 1 ? k : `tui.select.${k}`));
  };
  return { view, items, warning, terminal, calls, change, draw, press };
}

test("the empty state and list controls fit in 24 columns", async () => {
  const empty = await fixture();
  assert.match(empty.draw(24), /No jobs on this branch\nEsc close/);
  assert.match(empty.draw(), /No background jobs in this conversation branch/);
  const active = await fixture(job("Build"));
  assert.match(active.draw(24), /↑↓ Enter open Esc close/);
});

test("one row per job, active first; launch options are fixed and process stop requires confirmation", async t => {
  t.mock.method(Date, "now", () => 6000);
  const j = job("Compile", { kind: "javascript", wake: "enabled", output: "building…" });
  const f = await fixture(j, job("Past", { state: "finished", endedAt: 3000, exitCode: 0 }),
    job("Late", { state: "finished", endedAt: 4000, reason: "timeout" }));
  const list = f.draw();
  assert.match(list, /1 live · 2 finished.*1\/3\n› ▶ ◉ Compile +5s +will notify +running\n  ◷ Late +3s +timed out\n  ✓ Past +2s +done/);
  assert.doesNotMatch(list, /building/);
  assert.equal(f.calls.reads.length, 0);
  assert.match(f.view.render(80)[0], /\x1b\[1m/);
  assert.match(f.view.render(80)[1], /\x1b\[36m›/);
  assert.match(f.view.render(80).at(-1), /\x1b\[2m/);
  f.press("enter");
  assert.match(f.draw(), /building…/);
  assert.match(f.draw(20), /↑↓ f x i Esc/);
  assert.equal(f.calls.monitor, true);
  f.press('x');
  assert.equal(f.calls.monitor, false);
  assert.match(f.draw(), /Stop this job and all agents and jobs it started.*y \/ n/);
  f.press('esc', 'w');
  assert.equal(f.calls.monitor, true);
  assert.match(f.draw(), /▶ ◉ Compile .*running/);
  assert.doesNotMatch(f.draw(), /w wake/);
  assert.deepEqual(f.calls.reads, [{ id: j.id }]);
  assert.deepEqual(f.calls.stops, []);
  f.press("x", "n", "x", "y");
  assert.deepEqual(f.calls.stops, [j.id]);
});

test("a stop confirmation does not apply to a replacement with the same ID", async () => {
  const f = await fixture(job("one"));
  f.press("enter", "x");
  f.items[0] = job("one");
  f.press("y");
  assert.deepEqual(f.calls.stops, []);
  assert.equal(f.calls.monitor, true);
  f.view.dispose();
  assert.equal(f.calls.monitor, false);
});

test("follow decodes only on byte changes; pause, info, resize and final output are independent", async () => {
  const j = job("Smoke", { bytes: 80, output: Array.from({ length: 30 }, (_, i) => `line ${i}`).join("\n") + "\n", truncated: true });
  const f = await fixture(j);
  f.press("enter");
  assert.match(f.draw(), /Showing only the latest output\nFollowing +20–30\/30/);
  f.view.invalidate();
  f.draw(44);
  f.change();
  f.draw();
  f.press("pageUp");
  assert.match(f.draw(), /Following paused +9–19\/30/);
  f.press("w");
  assert.match(f.draw(), /Following paused +9–19\/30[\s\S]*f follow/);
  f.press("w", "i");
  f.draw();
  f.press("esc");
  j.output += "fresh\n";
  j.bytes += 6;
  assert.doesNotMatch(f.draw(), /fresh/);
  assert.deepEqual(f.calls.reads, [{ id: j.id }]);
  f.press("f");
  assert.match(f.draw(), /fresh/);
  assert.equal(f.calls.reads.length, 2);
  f.press("home");
  assert.match(f.draw(), /Following paused +1–11\/31/);
  Object.assign(j, { state: "finished", endedAt: 8000, exitCode: 7, output: "final only", bytes: 100, incomplete: true });
  f.change();
  assert.match(f.draw(), /✗ Smoke +100 B +7s +exit 7\nOutput is incomplete.*\nOutput +1–1\/1\nfinal only/);
  assert.doesNotMatch(f.draw(), /x stop|line |follow/);
  assert.equal(f.calls.reads.length, 3);
});

test("output shows the last progress update per line, preserving CRLF and tab indentation", async () => {
  const output = "setup\r\n\tif ok {\n\t\treturn\n" + "[ ] 0%\r".repeat(20) + "\x1b[2K[#] 98%\r\n0%\r99%\r";
  const f = await fixture(job("Download", { output }));
  f.press("enter");
  assert.match(f.draw(), /\nsetup\n   if ok \{\n      return\n\[#\] 98%\n99%\n/);
  f.press("right");
  assert.doesNotMatch(f.draw(), /col |0%/);
});

test("pan measures expanded tabs and shows the same columns as the initial view", async () => {
  const f = await fixture(job("Trace", { output: "\t".repeat(8) + "猫".repeat(12) + "TAIL" }));
  f.press("enter");
  assert.doesNotMatch(f.draw(48), /TAIL/);
  f.press("right");
  assert.match(f.draw(48), /col 25.*\n猫{12}TAIL\n/);
});

test("fullscreen stop confirmation stays visible with the activity panel above long output", async () => {
  const f = await fixture(job("Build", { kind: "bash", output: Array.from({ length: 60 }, (_, i) => `line ${i + 1}`).join("\n") }));
  f.press("enter");
  // Pi 1.11 with seven active agents and a job at 80×42; at 80×29 also include status and footer text.
  for (const [rows, visible] of [[42, 32], [29, 19]]) {
    f.terminal.rows = rows;
    f.draw();
    f.press("x");
    const screen = f.draw().split("\n").slice(0, visible).join("\n");
    assert.match(screen, /Stop this command and its processes\? y \/ n/);
    assert.match(screen, /▶ Build/);
    f.press("n");
  }
  assert.deepEqual(f.calls.stops, []);
  f.terminal.rows = 42;
  assert.match(f.draw(), /Following +44–60\/60\nline 44\n/);
  f.terminal.rows = 24;
  assert.match(f.draw(), /Following +49–60\/60\nline 49\n/);
  assert.equal(f.calls.reads.length, 1);
});

test("a JavaScript job explains when output appears, even if it finishes without writing", async () => {
  const j = job("Program", { kind: "javascript" });
  const f = await fixture(j);
  f.press("enter");
  assert.match(f.draw(), /\nOutput *\nOutput appears when the script finishes\nx stop  i info  Esc back$/);
  assert.match(f.draw(36), /\nOutput appears at the end\n/);
  Object.assign(j, { state: "finished", reason: "completed", endedAt: 2000 });
  f.change();
  assert.match(f.draw(), /\nNo output\n/);
  assert.equal(f.calls.reads.length, 1);
});

test("safe Unicode cells, scrollable complete paths, current output and no stale selection on expiry", async () => {
  const file = "/tmp/a b/" + "👩‍💻猫".repeat(16) + "/output.log";
  const j = job("Check", { label: "a\x1b[31m\n\u202e" + "猫".repeat(5000) });
  const f = await fixture(job("Other", { output: "second" }), j);
  for (const width of [1, 8, 24, 43, 120]) assert.doesNotMatch(f.draw(width), /\u202e/);
  f.press("enter");
  assert.match(f.draw(), /No output yet/);
  Object.assign(j, { bytes: 24, output: "\x1b]52;c;danger\x07hello\x9b\u202e", file, truncated: true });
  f.change();
  f.press("f", "f");
  assert.match(f.draw(), /hello/);
  assert.doesNotMatch(f.draw(), /danger|\x07|\x9b|\u202e/);
  f.press("i");
  assert.match(f.draw(36), /Label: a 猫/);
  f.terminal.rows = 42;
  f.press("end");
  assert.match(f.draw(36), /Copy it to keep it\nafter closing Pi, reloading or\nchanging branches\./);
  f.draw(16);
  f.press("end");
  assert(f.draw(16).replaceAll("\n", "").includes(file));
  f.press("esc", "x");
  f.items.pop();
  f.change();
  f.press("y", "w", "enter");
  assert.match(f.draw(), /second/);
  assert.doesNotMatch(f.draw(), /hello|danger/);
  assert.deepEqual(f.calls.stops, []);
});

test("process countdown uses existing redraws and wide output pans without re-reading", async t => {
  const clock = t.mock.method(Date, "now", () => 60000);
  const j = job("Build", { wake: "enabled", startedAt: 10000, deadlineAt: 180000, bytes: 2048, output: "猫".repeat(30) + "TAIL" });
  const f = await fixture(j);
  assert.match(f.draw(), /2 KiB +50s +2m 0s left +will notify +running/);
  f.press("enter");
  const paints = f.calls.paints;
  clock.mock.mockImplementation(() => 61000);
  assert.match(f.draw(), /51s +1m 59s left +will notify +running/);
  assert.equal(f.calls.paints, paints);
  assert.doesNotMatch(f.draw(48), /TAIL/);
  f.press("right");
  assert.match(f.draw(48), /col 25[\s\S]*TAIL/);
  f.press("left");
  assert.doesNotMatch(f.draw(48), /TAIL/);
  assert.equal(f.calls.reads.length, 1);
});

test('an empty live job shows when following is paused and keeps its controls readable', async () => {
  const j = job('Quiet', { kind: 'bash' });
  const f = await fixture(j);
  f.press('enter');
  assert.match(f.draw(), /\nOutput *\nNo output yet\nx stop  i info  Esc back$/);
  assert.match(f.draw(20), /\nx i Esc$/);
  for (const key of ['up', 'f']) {
    f.press(key);
    assert.match(f.draw(), /\nFollowing paused *\nNo output yet\nf follow  x stop  i info  Esc back$/);
    assert.match(f.draw(20), /\nf x i Esc$/);
    f.press('f');
    assert.match(f.draw(), /\nOutput *\nNo output yet\nx stop/);
  }
  Object.assign(j, { bytes: 5, output: 'ready' });
  f.change();
  f.press('f', 'f');
  assert.match(f.draw(), /\nFollowing +1–1\/1\nready\n/);
});

test('cut output points to the log only when Info can show its path', async () => {
  const j = job('Build', { output: 'end', truncated: true, file: '/tmp/build.log' });
  const f = await fixture(j);
  f.press('enter');
  assert.match(f.draw(), /\nShowing only the latest output · i shows the log path\n/);
  assert.match(f.draw(40), /\nShowing only the latest output\n/);
  f.press('i');
  assert.match(f.draw(), /Output file\n\/tmp\/build\.log\nTemporary file\./);
  f.press('i');
  Object.assign(j, { file: undefined, fileError: 'disk full' });
  f.change();
  assert.match(f.draw(), /\nShowing only the latest output\n/);
});

test('info does not suggest copying a log it could not read', async () => {
  const f = await fixture(job('Build', { state: 'finished', reason: 'exit', exitCode: 0, bytes: 5,
    file: '/tmp/build.log', truncated: true, outputFileError: 'ENOENT' }));
  f.press('enter');
  assert.doesNotMatch(f.draw(), /Showing only the latest output/);
  assert.match(f.draw(), /Could not read output: ENOENT[\s\S]*Output unavailable/);
  f.press('i');
  assert.match(f.draw(), /Could not read output: ENOENT\nOutput file\n\/tmp\/build\.log\nJob ID/);
});

test('info keeps the whole file note even when a word is wider than the terminal', async () => {
  const f = await fixture(job('Build', { file: '/t' }));
  f.terminal.rows = 60;
  f.press('enter', 'i');
  for (const width of [8, 11, 12, 36])
    assert(f.draw(width).replace(/\s/g, '').includes('CopyittokeepitafterclosingPi,reloadingorchangingbranches.'), `width ${width}`);
});

test('a signal does not hide a cleanup failure in the job list', async () => {
  const f = await fixture(job('Build', { state: 'finished', reason: 'cleanup_error', signal: 'SIGKILL' }));
  assert.match(f.draw(), /Build +cleanup failed/);
  f.press('enter', 'i');
  assert.match(f.draw(), /Reason: Cleanup failed. The job may still be running\nSignal: SIGKILL/);
});

test('stop prompts and the cleanup warning stay readable in narrow terminals', async () => {
  const f = await fixture(job('Build', { kind: 'bash' }), job('Script', { kind: 'javascript' }));
  f.press('enter', 'x');
  assert.match(f.draw(24), /^Stop job \+ children\? y\/n\n/);
  assert.match(f.draw(40), /^Stop job and all it started\? y\/n\n/);
  f.press('n', 'esc', 'down', 'enter', 'x');
  assert.match(f.draw(24), /^Stop command group\? y\/n\n/);
  f.press('n', 'esc');
  f.warning.warning = 'A job may still be running. Before /reload, check the computer running Pi for commands the job started.';
  f.change();
  assert(f.draw(40).replaceAll('\n', ' ').startsWith(f.warning.warning));
  f.terminal.rows = 14;
  assert.match(f.draw(40), /^A job may still be running[^\n]+…\n[\s\S]*▶ Build/);
});

test('a job shows how it ended only after it has stopped', async () => {
  const j = job('Build', { state: 'stopping', reason: 'cancelled' });
  const f = await fixture(j);
  assert.match(f.draw(), /▶ Build .*stopping/);
  f.press('enter', 'i');
  assert.doesNotMatch(f.draw(), /Reason:/);
  j.state = 'finished';
  for (const [reason, status] of [['cancelled', '○ Build .*stopped'], ['start_error', '✗ Build .*failed to start'],
    ['script_error', '✗ Build .*script failed']]) {
    j.reason = reason;
    f.change();
    assert.match(f.draw(), new RegExp(status));
    assert.match(f.draw(), /Reason: [A-Z]/);
  }
  f.press('esc', 'esc');
  Object.assign(j, { reason: 'signal', signal: 'SIGKILL' });
  f.change();
  assert.match(f.draw(48), /Build .*ended by SIGKILL/);
  assert.match(f.draw(47), /Build +SIGKILL\n/);
  j.reason = 'start_error';
  f.change();
  assert.match(f.draw(24), /Build +not started\n/);
});

test('finished jobs expose output errors and notice status but no rearming action', async () => {
  const f = await fixture(job('Build', { state:'finished', endedAt:5000, reason:'signal', signal:'SIGINT',
    wake:'pending', fileError:'disk full', output:'failed' }));
  assert.match(f.draw(), /0 live · 1 finished[\s\S]*Build .*notice pending +ended by SIGINT/);
  f.press('enter', 'w');
  assert.match(f.draw(), /Could not save output: disk full[\s\S]*failed/);
  f.press('i');
  assert.match(f.draw(), /Reason: A signal ended the command\nSignal: SIGINT\nCould not save output: disk full\nJob ID: Build\nCompletion notice: waiting to be delivered/);
  assert.doesNotMatch(f.draw(), /w wake|x stop/);
});

test("spinner and streaming redraws cannot increase output sampling, but completion is immediate", async t => {
  let now = 10000;
  t.mock.method(Date, "now", () => now);
  const j = job("Live", { output: "start" });
  const f = await fixture(j);
  assert.equal(f.view.capturesViewportInput, true);
  f.press("enter");
  f.draw();
  for (let i = 1; i <= 100; i++) {
    now += 10;
    j.bytes += 500;
    j.output = "progress " + i;
    f.draw();
  }
  assert.equal(f.calls.reads.length, 5);
  Object.assign(j, { state: "finished", output: "end", bytes: j.bytes + 3 });
  f.change();
  assert.match(f.draw(), /end/);
});

test("navigation formats only visible changed rows and never schedules another timer", async t => {
  t.mock.method(Date, "now", () => 60000);
  const interval = t.mock.method(globalThis, "setInterval");
  let labels = 0;
  const f = await fixture(...Array.from({ length: 500 }, (_, i) => ({
    ...job(String(i)), get label() { labels++; return "work"; },
  })));
  f.draw();
  assert(labels < 20);
  labels = 0;
  f.press("down");
  f.draw();
  assert.equal(labels, 2);
  f.press("enter");
  f.draw();
  const paints = f.calls.paints;
  for (let i = 0; i < 100; i++) f.view.render(80);
  assert.equal(f.calls.reads.length, 1);
  assert.equal(f.calls.paints, paints);
  assert.equal(f.view.render(80), f.view.render(80));
  assert.equal(interval.mock.callCount(), 0);
});

test("the Jobs paging hint appears only when the list spans pages and the hint fits", async () => {
  const f = await fixture(job("one"));
  assert.doesNotMatch(f.draw(), /PgUp/);
  f.items.push(job("two"), job("three"), job("four"));
  f.change();
  f.terminal.rows = 14;
  assert.match(f.draw(), /PgUp\/Dn page$/);
  assert.match(f.draw(47), /Esc close$/);
  f.terminal.rows = 15;
  assert.doesNotMatch(f.draw(), /PgUp/);
});

test("height-aware paging preserves identity, ignores foreign events and closes idempotently", async () => {
  const f = await fixture(...Array.from({ length: 50 }, (_, i) => job(`build${i}`)));
  assert.match(f.draw(), /1\/50/);
  f.terminal.rows = 14;
  assert.equal(f.draw().split("\n").length, 5);
  f.press("pageDown");
  assert.match(f.draw(), /4\/50[\s\S]*› ▶ build46/);
  f.items.push(job("new"));
  f.change();
  assert.match(f.draw(), /5\/51[\s\S]*› ▶ build46/);
  f.press("end");
  assert.match(f.draw(), /51\/51/);
  const before = f.calls.paints;
  f.change("foreign");
  f.press("esc");
  f.view.dispose();
  f.change();
  assert.equal(f.calls.paints, before);
  assert.equal(f.calls.off, 1);
  assert.equal(f.calls.done, 1);
  assert.deepEqual(f.calls.stops, []);
});

test('bursts regroup once before render or input, including expiry during a stop confirmation', async () => {
  const f = await fixture(job('old'), job('selected'));
  f.draw();
  const before = f.calls.snapshots;
  for (let n = 0; n < 1000; n++) { f.items.push(job(`new${n}`)); f.change(); }
  assert.equal(f.calls.snapshots, before);
  assert.match(f.draw(), /1001\/1002[\s\S]*› ▶ selected/);
  assert.equal(f.calls.snapshots, before + 1);
  f.press('enter', 'x');
  f.items.splice(1, 1);
  f.change();
  f.press('y');
  assert.deepEqual(f.calls.stops, []);
  assert.match(f.draw(), /1\/1001[\s\S]*› ▶ new999/);
});

test('an empty inspector selects the first arrival even during a burst', async () => {
  const f = await fixture();
  f.items.push(job('first'));
  f.change();
  f.items.push(job('second'));
  f.change();
  assert.match(f.draw(), /2\/2[\s\S]*› ▶ first/);
});

test('the stop confirmation survives the transition into draining and can also open there', async () => {
  const j = job('Writer', { stop: () => true });
  const f = await fixture(j);
  f.press('enter', 'x');
  j.state = 'draining';
  f.change();
  assert.match(f.draw(), /Stop this job and all agents and jobs it started/);
  f.press('n');
  assert.match(f.draw(), /x stop/);
  f.press('x', 'y');
  assert.deepEqual(f.calls.stops, [j.id]);
  j.stop = undefined;
  f.change();
  assert.doesNotMatch(f.draw(), /x stop/);
});

test('an open job ignores unrelated transitions, but not its own expiry or a cleanup warning', async () => {
  const f = await fixture(job('Selected', { output: 'text' }), job('Other'));
  f.press('down', 'enter');
  f.draw();
  const before = f.calls.snapshots;
  f.press('esc', 'enter');
  assert.equal(f.calls.snapshots, before);
  for (let n = 0; n < 50; n++) {
    f.items.push(job(`Past${n}`, { state: 'finished', endedAt: 2000, exitCode: 0 }));
    f.change();
    assert.match(f.draw(), /▶ Selected/);
  }
  assert.equal(f.calls.snapshots, before);
  f.press('i');
  f.warning.warning = 'A job may still be running';
  f.change();
  assert.match(f.draw(), /job may still be running/);
  f.press('esc', 'x');
  f.items[0].state = 'finished';
  f.change();
  f.press('y');
  assert.deepEqual(f.calls.stops, []);
  assert.equal(f.calls.snapshots, before);
  // Returning shows the current order with the same job selected.
  f.press('esc');
  assert.match(f.draw(), /1 live · 51 finished +52\/52/);
  assert.match(f.draw(), /› . Selected/);
  assert.equal(f.calls.snapshots, before + 1);
  f.press('enter');
  f.items.shift();
  f.change();
  assert.match(f.draw(), /1 live · 50 finished +1\/51[\s\S]*› ▶ Other/);
});

test('a failed log read is shown while the job stays intact, and reopening reads again', async () => {
  const j = job('Build', { state: 'finished', endedAt: 5000, exitCode: 0, bytes: 9, file: '/tmp/build.log',
    outputFileError: 'Error: EMFILE', output: '' });
  const f = await fixture(j);
  f.press('enter');
  assert.match(f.draw(), /✓ Build[\s\S]*Could not read output: Error: EMFILE[\s\S]*Output unavailable/);
  assert.doesNotMatch(f.draw(), /incomplete|No output/);
  f.press('i');
  assert.match(f.draw(), /Error: EMFILE[\s\S]*\/tmp\/build\.log/);
  f.press('esc', 'esc');
  delete j.outputFileError;
  j.output = 'important';
  f.press('enter');
  assert.match(f.draw(), /important/);
  assert.doesNotMatch(f.draw(), /EMFILE/);
  f.press('i');
  assert.doesNotMatch(f.draw(), /EMFILE/);
});

test("Info wraps a safe job label; confirmation preserves its ends without wrapping the list", async () => {
  const label = "Run integration " + "👩‍💻猫".repeat(15) + " on macOS";
  const j = job("scan", { kind: "bash", label: "\x1b[31m" + label + "\x1b[0m\x1b]52;c;danger\x07\u202e" });
  const f = await fixture(job("other"), j);
  assert.equal(f.draw(52).split("\n").length, 4);
  f.press("enter", "i");
  for (const w of [24, 52, 120]) {
    const info = f.draw(w);
    assert(info.replaceAll("\n", "").includes("Label: " + label));
    assert.doesNotMatch(info, /danger|\u202e/);
  }
  f.press("esc", "x");
  for (const w of [1, 8, 24, 52, 120]) {
    const heading = f.draw(w).split("\n")[1];
    assert.doesNotMatch(heading, /danger|\u202e|\ufffd/);
    if (w >= 24) assert.match(heading, /Run.*macOS/);
    if (w === 120) assert(heading.includes(label));
  }
  f.press("y", "i");
  Object.assign(j, { state: "finished", reason: "cancelled", signal: "SIGKILL" });
  f.change();
  assert.match(f.draw(52), /Stopped before it finished\nSignal: SIGKILL/);
  j.stopReason = "user";
  f.change();
  assert.match(f.draw(52), /Stopped by user\nSignal: SIGKILL/);
});
