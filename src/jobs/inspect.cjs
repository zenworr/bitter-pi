"use strict";
const { loadActivity, sliceByColumn, truncateToWidth, visibleWidth, stripTerminalSequences } = require("./host.cjs");
const { elapsed, shortId } = require("../shared/display.cjs");
const { bytes, stateLabel } = require("./render.cjs");
const { CHANGED } = require("./status.cjs");

/** @import { EventBus, ExtensionContext, Theme } from "@earendil-works/pi-coding-agent" */
/** @import { Job } from "./types.ts" */
/** @typedef {Pick<ReturnType<typeof import('./controller.cjs').controller>, 'warning' | 'inspectAll' | 'inspectItem' | 'read' | 'cancel' | 'monitor'>} Inspector */

/** @param {string} s */
const printable = s => s.replace(/[\x00-\x09\x0b-\x1f\x7f-\x9f\p{Bidi_Control}\p{Cs}\u2028\u2029]/gu, " ");
// A trailing CR (including CRLF) moves the cursor without overwriting the line.
/** @param {string} s */
function outputLine(s) {
  let end = s.length;
  while (s[end - 1] === "\r") end--;
  return printable(s.slice(s.lastIndexOf("\r", end - 1) + 1, end).replaceAll("\t", "   "));
}
// Labels have no size limit. Only inspect both ends on explicit request.
/** @param {string} s @param {boolean} [detail] */
function line(s, detail = false) {
  const text = !detail ? s.slice(0, 512) : s.length <= 4096 ? s : s.slice(0, 2048) + "…" + s.slice(-2048);
  return printable(stripTerminalSequences(text)).replace(/\s+/gu, " ").trim();
}
/** @param {string} text @param {number} width */
function middle(text, width) {
  const size = visibleWidth(text);
  if (size <= width || width < 3) return text;
  const tail = Math.floor((width - 1) / 2);
  return sliceByColumn(text, 0, width - tail - 1, true) + "…" + sliceByColumn(text, size - tail, tail, true);
}
/** @param {Job} x */
const live = x => x.state !== "finished";
/** @param {Job} x */
const stoppable = x => x.state === "starting" || x.state === "running" || (x.state === "draining" && !!x.stop);
// Keep pending notices easy to find without counting a finished job as live.
/** @param {Job[]} items */
function group(items) {
  /** @type {Job[]} */ const active = [];
  /** @type {Job[]} */ const pending = [];
  /** @type {Job[]} */ const history = [];
  for (let i = items.length - 1; i >= 0; i--) {
    const x = items[i];
    (live(x) ? active : x.wake === "pending" ? pending : history).push(x);
  }
  return { rows: active.concat(pending, history), count: active.length };
}

// Compact rows need the space for the job name.
/** @param {Job} x @param {Theme} theme @param {boolean} compact */
function status(x, theme, compact) {
  const { reason } = x;
  // A JavaScript job records why it is stopping before it has stopped.
  if (live(x)) return [theme.fg("accent", "▶"), stateLabel(x.state)];
  if (reason === "cancelled") return [theme.fg("muted", "○"), "stopped"];
  if (reason === "timeout") return [theme.fg("warning", "◷"), "timed out"];
  if (reason === "signal") return [theme.fg("error", "✗"), compact && x.signal ? x.signal : "ended by " + (x.signal || "signal")];
  if (reason === "start_error") return [theme.fg("error", "✗"), compact ? "not started" : "failed to start"];
  if (reason === "script_error") return [theme.fg("error", "✗"), "script failed"];
  if (reason === "cleanup_error") return [theme.fg("error", "✗"), "cleanup failed"];
  if (reason === "completed" || x.exitCode === 0) return [theme.fg("success", "✓"), "done"];
  return [theme.fg("error", "✗"), x.exitCode == null ? "failed" : `exit ${x.exitCode}`];
}

const reasons = {
  completed: "The script finished", exit: "The command exited", cancelled: "Stopped before it finished",
  timeout: "Reached its time limit", signal: "A signal ended the command", start_error: "Could not start",
  script_error: "The script failed", cleanup_error: "Cleanup failed. The job may still be running",
};
const temporary = "Temporary file. Copy it to keep it after closing Pi, reloading or changing branches.";
const notices = { off: "off", enabled: "on completion", pending: "waiting to be delivered", sent: "sent" };

/** @param {Job} x @param {string} [readError] */
const outputError = (x, readError) => x.fileError ? "Could not save output: " + x.fileError
  : readError && "Could not read output: " + readError;

const prompts = {
  bash: ["Stop this command and its processes? y / n", "Stop command group? y/n", "Stop? y/n"],
  javascript: ["Stop this job and all agents and jobs it started? y / n", "Stop job and all it started? y/n", "Stop job + children? y/n", "Stop? y/n"],
};

// The cleanup warning is longer than most terminals are wide. Keep it to one
// clipped row when wrapping would push the jobs or output off the screen.
/** @param {string} text @param {number} width @param {number} limit */
function wrap(text, width, limit) {
  const rows = [""];
  for (const word of text.split(" ")) {
    const last = rows[rows.length - 1];
    if (last && last.length + 1 + word.length > width) rows.push(word);
    else rows[rows.length - 1] = last ? last + " " + word : word;
  }
  return rows.length > limit ? [text] : rows;
}

// Beyond that, only the explicitly opened info page wraps, prose at words. Don't ellipsize a copyable ID
// or path, or segment a whole output tail on every resize.
/** @param {Job} x @param {number} width @param {string} [readError] */
function info(x, width, readError) {
  const label = line(x.label || "", true);
  const fields = label ? ["Label: " + label] : [];
  const stopped = x.reason === "cancelled" && x.stopReason === "user";
  const reason = x.reason && !live(x) ? "Reason: " + (stopped ? "Stopped by user" : reasons[x.reason]) : "";
  if (reason) fields.push(reason);
  if (x.exitCode != null) fields.push("Exit code: " + x.exitCode);
  if (x.signal) fields.push("Signal: " + x.signal);
  for (const error of [x.error, outputError(x, readError)]) if (error) fields.push(line(error));
  if (x.file) fields.push("Output file", x.file, ...(readError ? [] : [temporary]));
  fields.push("Job ID: " + x.id);
  if (x.kind) fields.push("Type: " + (x.kind === "bash" ? "Bash" : "JavaScript"));
  const parent = x.line?.parent;
  if (parent) fields.push("Started by: " + (parent.parent ? "" : "main session ") + parent.id + (parent.invocation ? ` · run ${parent.invocation}` : ""));
  if (x.deadlineAt) fields.push(`Time limit: ${elapsed(x.deadlineAt - (x.createdAt ?? x.startedAt ?? 0))}`);
  fields.push("Completion notice: " + notices[x.wake]);
  const rows = [], segments = new Intl.Segmenter(undefined, { granularity: "grapheme" });
  for (const field of fields) {
    if (width >= 12 && (field === reason || field === temporary)) { rows.push(...wrap(field, width, Infinity)); continue; }
    let row = "", used = 0;
    for (const { segment } of segments.segment(printable(stripTerminalSequences(field)).replaceAll("\n", " "))) {
      const n = visibleWidth(segment);
      if (row && used + n > width) { rows.push(row); row = ""; used = 0; }
      row += segment;
      used += n;
    }
    rows.push(row);
  }
  return rows;
}

/** @param {ExtensionContext} ctx @param {Inspector} c @param {EventBus} events @returns {Promise<void>} */
async function inspect(ctx, c, events) {
  const { cell, hints } = await loadActivity();
  return ctx.ui.custom((tui, theme, keys, done) => {
    const hint = hints(keys);
    /** @type {Job[]} */ let items = [];
    /** @type {string | undefined} */ let warning;
    /** @type {string | undefined} */ let readError;
    /** @type {string[] | undefined} */ let lines;
    /** @type {string[]} */ let body = [];
    /** @type {string[] | undefined} */ let infoRows;
    // Keep at most two pages of unselected rows across keyboard navigation.
    /** @type {Map<number, string>} */ const cache = new Map();
    let index = 0, count = 0, width = 0, height = 0, page = 1, scroll = 0;
    /** @type {string | undefined} */ let detail;
    /** @type {Job | undefined} */ let confirm;
    let showInfo = false, follow = true, disposed = false, focused = false;
    /** @type {number | undefined} */ let stamp;
    let truncated = false, saved = 0, length = 0, column = 0, tick = 0, readAt = 0;
    const current = () => detail ? c.inspectItem(detail) : items[index] && c.inspectItem(items[index].id);
    function invalidate() { lines = infoRows = undefined; cache.clear(); }
    function paint() { lines = undefined; tui.requestRender(); }
    /** @param {Job} [job] */
    function ask(job) {
      confirm = job;
      if (focused) c.monitor(!job);
    }
    /** @param {string} [id] */
    function open(id) {
      detail = id;
      if (confirm) ask();
      showInfo = truncated = false;
      follow = true;
      stamp = infoRows = readError = undefined;
      scroll = column = 0;
      body = [];
    }
    // A burst of job transitions needs one regroup per frame, not per event.
    // Input must also see expiry before acting on a selection or confirmation.
    let dirty = true;
    function update() {
      if (!dirty) return;
      dirty = false;
      // Detail needs only the selected record, even when other jobs change.
      invalidate();
      const item = detail && c.inspectItem(detail);
      if (item) {
        // Drop stale rows (including logs from abandoned branches).
        items.length = 0;
        warning = c.warning().warning;
        if (confirm && (confirm !== item || !stoppable(item))) ask();
        return;
      }
      list(detail ?? items[index]?.id);
    }
    /** @param {string} [id] */
    function list(id) {
      const snapshot = c.inspectAll();
      warning = snapshot.warning;
      ({ rows: items, count } = group(snapshot.items));
      index = id ? items.findIndex(x => x.id === id) : 0;
      if (index < 0) { index = 0; open(); }
    }
    function dispose() {
      if (disposed) return;
      disposed = true;
      if (focused) c.monitor(false);
      off();
    }
    const off = events.on(CHANGED, s => {
      if (disposed || !s || typeof s !== "object" || !("sessionId" in s) || s.sessionId !== ctx.sessionManager.getSessionId()) return;
      const request = !dirty;
      dirty = true;
      // Establish a missing selection now, before another launch reorders it.
      if (!current()) update();
      if (request) tui.requestRender();
    });
    update();
    tui.requestRender();
    return {
      capturesViewportInput: true, dispose, invalidate,
      set focused(/** @type {boolean} */ on) {
        focused = on;
        c.monitor(on && !confirm);
      },
      render(w) {
        update();
        const h = tui.terminal?.rows ?? 24, item = detail ? current() : undefined;
        // The existing activity widget already requests frames for live work.
        // Bytes can advance even for a split UTF-8 character.
        const version = item?.bytes;
        const now = count && (item ? live(item) : index < count + page) ? Date.now() : 0;
        // Bound decoding during streaming redraws, except on open/resume or completion.
        const changed = item && !showInfo && stamp !== version && (stamp === undefined || !live(item)
          || (follow && (now < readAt || now - readAt >= 250)));
        const second = Math.floor(now / 1000);
        if (lines && width === w && height === h && !changed && second === tick) return lines;
        if (width !== w || height !== h) invalidate();
        if (tick !== second) {
          for (const i of cache.keys()) if (i < count) cache.delete(i);
          tick = second;
        }
        width = w; height = h;
        const rows = [], compact = w < 48;
        const budget = Math.min(20, Math.max(5, h - 9));
        /** @param {string} right */
        function room(right) {
          const space = w - visibleWidth(right) - 1;
          return space < 7 ? w : space;
        }
        /** @param {string} left @param {string} right */
        function pair(left, right) {
          const space = room(right);
          return space === w ? truncateToWidth(left, w, "…") : cell(left, space) + " " + theme.fg("dim", right);
        }
        /** @param {Job} x @param {boolean} selected */
        function row(x, selected) {
          const [mark, state] = status(x, theme, compact);
          let label = line(x.label || "", !!confirm) || shortId(x.id) || "Job";
          const prefix = detail ? "" : selected ? theme.fg("accent", "› ") : "  ";
          const badge = x.wake === "enabled" || x.wake === "pending" ? theme.fg("thinkingHigh", " ◉") : "";
          const stats = [];
          if (w >= 64 && x.bytes) stats.push(bytes(x.bytes));
          if (w >= 48 && (x.endedAt != null || now)) stats.push(elapsed((x.endedAt ?? now) - (x.startedAt ?? x.createdAt)));
          if (w >= 36 && x.deadlineAt && stoppable(x)) stats.push(elapsed(x.deadlineAt - now + 999) + " left");
          if (w >= 50 && x.wake !== "off") stats.push(x.wake === "enabled" ? "will notify" : "notice " + x.wake);
          stats.push(state);
          const right = stats.join("  "), left = prefix + mark + badge + " ";
          if (confirm) label = middle(label, room(right) - visibleWidth(left));
          const name = theme.fg(selected ? "accent" : "text", label);
          return pair(left + (detail ? theme.bold(name) : name), right);
        }
        /** @param {string} s */
        const clip = s => truncateToWidth(s, w, "…");
        if (warning) for (const text of wrap(line(warning), w, budget >> 1)) rows.push(clip(theme.fg("warning", text)));
        let help;
        if (!item) {
          const counts = !items.length || w < 20 ? "" : w < 36 ? `  ${count} live` : `  ${count} live · ${items.length - count} finished`;
          rows.push(pair(theme.bold(theme.fg("accent", "Jobs")) + theme.fg("muted", counts), items.length ? `${index + 1}/${items.length}` : ""));
          page = Math.max(1, budget - rows.length - 1);
          const start = Math.max(0, Math.min(index - Math.floor(page / 2), items.length - page));
          for (let i = start; i < Math.min(items.length, start + page); i++) {
            let text = i === index ? undefined : cache.get(i);
            if (text === undefined) {
              text = row(items[i], i === index);
              if (cache.size >= 2 * page) cache.clear();
              if (i !== index) cache.set(i, text);
            }
            rows.push(text);
          }
          if (!items.length) rows.push(clip(theme.fg("muted", w < 46 ? "No jobs on this branch" : "No background jobs in this conversation branch")));
          help = !items.length ? "Esc close" : compact ? "↑↓ Enter open Esc close" : "↑↓ select  Enter open  Esc close";
          if (!compact && items.length > page) {
            const paged = help + "  PgUp/Dn page";
            if (visibleWidth(hint(paged)) <= w) help = paged;
          }
        } else {
          rows.push(row(item, true));
          if (changed) {
            const result = c.read({ id: item.id });
            stamp = version;
            readAt = now;
            truncated = !!result.truncated && !!result.output;
            readError = result.outputFileError;
            // Escape sequences can span lines. Strip those first, but process
            // Unicode controls only for rows that actually reach the viewport.
            body = stripTerminalSequences(result.output || "").split("\n");
            if (body.at(-1) === "") body.pop();
          }
          if (!showInfo) {
            const errors = [item.error, outputError(item, readError)];
            for (const error of errors) if (error) rows.push(clip(theme.fg("error", line(error))));
          }
          if (!showInfo && (truncated || item.incomplete)) {
            const issues = [];
            if (item.incomplete) issues.push("Output is incomplete");
            if (truncated) issues.push("Showing only the latest output");
            const notice = issues.join(" · "), more = notice + " · i shows the log path";
            rows.push(clip(theme.fg("warning", truncated && item.file && visibleWidth(more) <= w ? more : notice)));
          }
          page = Math.max(1, budget - rows.length - 2);
          const content = showInfo ? (infoRows ??= info(item, w, readError)) : body.length ? body
            : [readError ? "Output unavailable" : !live(item) ? "No output"
              : item.kind === "javascript" ? w < 38 ? "Output appears at the end" : "Output appears when the script finishes" : "No output yet"];
          length = content.length;
          const end = Math.max(0, length - page);
          scroll = follow && !showInfo ? end : Math.min(scroll, end);
          const empty = !showInfo && !body.length;
          const mode = showInfo ? "Info" : !live(item) || (empty && follow) ? "Output" : follow ? "Following" : "Following paused";
          const pan = column && !showInfo ? " · col " + (column + 1) : "";
          rows.push(pair(theme.fg("muted", mode + pan), empty ? "" : `${scroll + 1}–${Math.min(length, scroll + page)}/${length}`));
          for (let i = scroll; i < Math.min(length, scroll + page); i++) {
            const value = outputLine(content[i]);
            rows.push(theme.fg("text", clip(pan ? sliceByColumn(value, column, w, true) : value)));
          }
          const stop = stoppable(item) ? "  x stop" : "";
          const toggle = live(item) && !(empty && follow) ? follow ? "  f pause following" : "  f follow" : "";
          const controls = (w >= 68 && !empty ? "  ←→ pan" : "") + toggle + stop + "  i info";
          const short = "↑↓" + (toggle ? " f" : "") + (stop ? " x" : "") + " i Esc";
          help = showInfo ? "↑↓ scroll  Esc back"
            : empty ? w >= controls.length + 8 ? controls.trimStart() + "  Esc back" : short.slice(3)
            : w >= controls.length + 20 ? "↑↓ scroll" + controls + "  Esc back"
            : w >= controls.length + 7 ? "↑↓" + controls + "  Esc" : short;
        }
        if (confirm && item) {
          const options = prompts[item.kind === "bash" ? "bash" : "javascript"];
          const prompt = options.find(s => s.length <= w) ?? "Stop? y/n";
          // Fullscreen widgets can clip the bottom of the editor.
          rows.unshift(clip(theme.fg("warning", prompt)));
        } else rows.push(clip(theme.fg("dim", hint(help))));
        return lines = rows;
      },
      handleInput(data) {
        update();
        const item = current();
        if (confirm) {
          if (data === "y" && item === confirm && stoppable(item)) c.cancel(item);
          ask();
        } else if (keys.matches(data, "tui.select.cancel")) {
          if (showInfo) { showInfo = false; scroll = saved; }
          else if (detail) {
            if (!items.length) list(detail);
            open();
          }
          else { dispose(); return done(); }
        } else if (item) {
          const delta = keys.matches(data, "tui.select.up") ? -1 : keys.matches(data, "tui.select.down") ? 1
            : keys.matches(data, "tui.select.pageUp") ? -page : keys.matches(data, "tui.select.pageDown") ? page
            : keys.matches(data, "tui.editor.cursorLineStart") ? -Infinity : keys.matches(data, "tui.editor.cursorLineEnd") ? Infinity : 0;
          if (delta && !detail) index = Math.max(0, Math.min(items.length - 1, index + delta));
          else if (delta) {
            if (!showInfo) follow = false;
            scroll = Math.max(0, Math.min(length - page, scroll + delta));
          } else if (detail && !showInfo && (keys.matches(data, "tui.editor.cursorRight") || keys.matches(data, "tui.editor.cursorLeft"))) {
            const step = Math.max(1, width >> 1);
            if (keys.matches(data, "tui.editor.cursorLeft")) column = Math.max(0, column - step);
            else if (body.slice(scroll, scroll + page).some(s => visibleWidth(outputLine(s)) > column + width)) column += step;
          } else if (!detail && keys.matches(data, "tui.select.confirm")) open(item.id);
          else if (detail && data === "i") {
            if (!showInfo) saved = scroll;
            showInfo = !showInfo;
            scroll = showInfo ? 0 : saved;
          } else if (detail && !showInfo && data === "f" && live(item)) {
            follow = !follow;
            if (follow) readAt = -Infinity;
          } else if (detail && !showInfo && data === "x" && stoppable(item)) ask(item);
          else return;
        } else return;
        paint();
      },
    };
  });
}

exports.inspect = inspect;
