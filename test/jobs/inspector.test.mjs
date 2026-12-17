import test from "node:test";
import assert from "node:assert/strict";
import { stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import "../../extensions/jobs.ts";
import { inspect } from "../../src/jobs/inspect.cjs";

const job = (id, fields) => ({ id, label: id, startedAt: 1000, bytes: 0, state: "running", wake: "off", ...fields });
const keys = { left: "tui.editor.cursorLeft", right: "tui.editor.cursorRight", enter: "tui.select.confirm", esc: "tui.select.cancel", home: "tui.editor.cursorLineStart", end: "tui.editor.cursorLineEnd" };
async function fixture(...items) {
  const terminal = { rows: 24 }, calls = { reads: [], stops: [], toggles: [], off: 0, paints: 0, done: 0 };
  let view, change;
  const theme = {
    fg: (color, s) => `\x1b[${({ accent: 36, success: 32, error: 31, warning: 33, dim: 2 })[color] ?? 39}m${s}\x1b[39m`,
    bold: s => `\x1b[1m${s}\x1b[22m`,
  };
  const ctx = {
    sessionManager: { getSessionId: () => "test" },
    ui: { custom(fn) {
      view = fn({ terminal, requestRender: () => calls.paints++ }, theme, { matches: (s, k) => s === k }, () => calls.done++);
    } },
  };
  const find = id => items.find(x => x.id === id);
  await inspect(ctx, {
    inspectItem: find,
    inspectAll: () => ({ items: items.slice() }),
    read(p) {
      calls.reads.push(p);
      return find(p.id);
    },
    watch(p, owner) {
      calls.toggles.push({ ...p, owner: owner === ctx });
      const j = find(p.id);
      j.wake = !p.enabled ? "off" : j.state === "finished" ? "pending" : "enabled";
      delete j.deliveryError;
      change();
      return { id: p.id, changed: true, wake: j.wake };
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
  return { view, items, terminal, calls, change, draw, press };
}

test("one row per job, active first; toggle wake in place and confirm process stop separately", async t => {
  t.mock.method(Date, "now", () => 6000);
  const j = job("Compile", { wake: "enabled", output: "building…" });
  const f = await fixture(j, job("Past", { state: "finished", endedAt: 3000, exitCode: 0 }),
    job("Late", { state: "finished", endedAt: 4000, reason: "timeout" }));
  const list = f.draw();
  assert.match(list, /1 live · 2 finished.*1\/3\n› ▶ ◉ Compile +0:05 +on exit +running\n  ◷ Late +0:03 +timeout\n  ✓ Past +0:02 +done/);
  assert.doesNotMatch(list, /building/);
  assert.equal(f.calls.reads.length, 0);
  assert.match(f.view.render(80)[0], /\x1b\[1m/);
  assert.match(f.view.render(80)[1], /\x1b\[36m›/);
  assert.match(f.view.render(80).at(-1), /\x1b\[2m/);
  f.press("enter");
  assert.match(f.draw(), /building…\n.*w wake off/);
  assert.match(f.draw(20), /↑↓ f x w i Esc/);
  f.press("x");
  assert.match(f.draw(), /Stop job, descendants.*y \/ n/);
  f.press("esc", "w");
  assert.match(f.draw(), /▶ Compile .*running[\s\S]*building…\n.*w wake on/);
  assert.doesNotMatch(f.draw(), /on exit|◉/);
  f.press("w");
  assert.match(f.draw(), /▶ ◉ Compile .*on exit[\s\S]*w wake off/);
  assert.deepEqual(f.calls.toggles, [false, true].map(enabled => ({ id: j.id, enabled, owner: true })));
  assert.deepEqual(f.calls.reads, [{ id: j.id }]);
  assert.deepEqual(f.calls.stops, []);
  f.press("x", "n", "x", "y");
  assert.deepEqual(f.calls.stops, [j.id]);
});

test("follow decodes only on byte changes; pause, info, resize and final output are independent", async () => {
  const j = job("Smoke", { bytes: 80, output: Array.from({ length: 30 }, (_, i) => `line ${i}`).join("\n") + "\n", truncated: true });
  const f = await fixture(j);
  f.press("enter");
  assert.match(f.draw(), /Truncated · latest output\nFollowing +20–30\/30/);
  f.view.invalidate();
  f.draw(44);
  f.change();
  f.draw();
  f.press("pageUp");
  assert.match(f.draw(), /Paused +9–19\/30/);
  f.press("w");
  assert.match(f.draw(), /Paused +9–19\/30[\s\S]*w wake off/);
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
  assert.match(f.draw(), /Paused +1–11\/31/);
  Object.assign(j, { state: "finished", endedAt: 8000, exitCode: 7, output: "final only", bytes: 100, incomplete: true });
  f.change();
  assert.match(f.draw(), /✗ Smoke +100 B +0:07 +exit 7\nOutput incomplete.*\nOutput +1–1\/1\nfinal only/);
  assert.doesNotMatch(f.draw(), /x stop|line |follow/);
  assert.equal(f.calls.reads.length, 3);
});

test("safe Unicode cells, scrollable complete paths, current output and no stale selection on expiry", async () => {
  const file = "/tmp/a b/" + "👩‍💻猫".repeat(16) + "/output.log";
  const j = job("Check", { label: "a\x1b[31m\n\u202e" + "猫".repeat(5000) });
  const f = await fixture(job("Other", { output: "second" }), j);
  for (const width of [1, 8, 24, 43, 120]) assert.doesNotMatch(f.draw(width), /\u202e/);
  f.press("enter");
  assert.match(f.draw(), /no output/);
  Object.assign(j, { bytes: 24, output: "\x1b]52;c;danger\x07hello\x9b\u202e", file, truncated: true });
  f.change();
  f.press("f", "f");
  assert.match(f.draw(), /hello/);
  assert.doesNotMatch(f.draw(), /danger|\x07|\x9b|\u202e/);
  f.press("i");
  assert(f.draw(16).replaceAll("\n", "").includes(file));
  f.press("esc", "x");
  f.items.pop();
  f.change();
  f.press("y", "w", "enter");
  assert.match(f.draw(), /second/);
  assert.doesNotMatch(f.draw(), /hello|danger/);
  assert.deepEqual(f.calls.stops, []);
  assert.deepEqual(f.calls.toggles, []);
});

test("process countdown uses existing redraws and wide output pans without re-reading", async t => {
  const clock = t.mock.method(Date, "now", () => 60000);
  const j = job("Build", { wake: "enabled", startedAt: 10000, deadlineAt: 180000, bytes: 2048, output: "猫".repeat(30) + "TAIL" });
  const f = await fixture(j);
  assert.match(f.draw(), /2 KiB +0:50 +2:00 left +on exit +running/);
  f.press("enter");
  const paints = f.calls.paints;
  clock.mock.mockImplementation(() => 61000);
  assert.match(f.draw(), /0:51 +1:59 left +on exit +running/);
  assert.equal(f.calls.paints, paints);
  assert.doesNotMatch(f.draw(48), /TAIL/);
  f.press("right");
  assert.match(f.draw(48), /col 25[\s\S]*TAIL/);
  f.press("left");
  assert.doesNotMatch(f.draw(48), /TAIL/);
  assert.equal(f.calls.reads.length, 1);
});

test("late wake tracks the same finished job across active/history reordering; pending can be disabled but sent is final", async t => {
  t.mock.method(Date, "now", () => 60000);
  const j = job("Smoke", { state: "finished", endedAt: 9000, reason: "exit", exitCode: 7, output: "first\nsecond", incomplete: true, truncated: true });
  const f = await fixture(j, job("Live"));
  f.press("down", "enter");
  assert.match(f.draw(), /✗ Smoke +0:08 +exit 7\nOutput incomplete · Truncated · latest output[\s\S]*first\nsecond\n.*w wake on/);
  f.press("w");
  assert.match(f.draw(), /✗ ◉ Smoke +0:08 +wake pending +exit 7/);
  f.press("esc");
  assert.match(f.draw(), /2 live · 0 finished[\s\S]*› ✗ ◉ Smoke/);
  f.press("enter", "w", "esc");
  assert.match(f.draw(), /1 live · 1 finished[\s\S]*› ✗ Smoke/);
  f.press("enter", "w");
  j.proposed = true;
  f.change();
  assert.doesNotMatch(f.draw(), /w wake|x stop/);
  f.press("w");
  Object.assign(j, { proposed: false, wake: "sent" });
  f.change();
  f.press("w", "x", "y");
  assert.match(f.draw(), /✗ Smoke +0:08 +wake sent +exit 7/);
  assert.doesNotMatch(f.draw(), /w wake|x stop/);
  assert.deepEqual(f.calls.toggles, [true, false, true].map(enabled => ({ id: j.id, enabled, owner: true })));
  assert.deepEqual(f.calls.stops, []);
});

test("failed delivery keeps the process result, retry hint, diagnostics and complete job info", async () => {
  const f = await fixture(job("Build", { state: "finished", endedAt: 5000, deadlineAt: 12000, reason: "signal", signal: "SIGINT",
    wake: "pending", deliveryError: "not confirmed", fileError: "disk full", output: "failed" }));
  assert.match(f.draw(), /1 live · 0 finished[\s\S]*✗ ! Build .*\/jobs retry +SIGINT/);
  f.press("enter");
  assert.match(f.draw(), /disk full\n\/jobs retry · not confirmed[\s\S]*failed\n.*w wake off/);
  f.press("i", "w");
  assert.match(f.draw(), /Time limit: 11s\nExit wake: pending\nReason: signal\nSignal: SIGINT/);
  assert.deepEqual(f.calls.toggles, []);
  f.press("esc", "w");
  assert.doesNotMatch(f.draw(), /retry|not confirmed/);
  assert.match(f.draw(), /SIGINT\ndisk full[\s\S]*failed\n.*w wake on/);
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
