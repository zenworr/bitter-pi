"use strict";
const { loadActivity, sliceByColumn, truncateToWidth, visibleWidth, stripTerminalSequences } = require("./host.cjs");
const { bytes, linkedExit, shortId } = require("./render.cjs");
const { CHANGED } = require("./status.cjs");

/** @import { EventBus, ExtensionContext, Theme } from "@earendil-works/pi-coding-agent" */
/** @import { Item, ReadPreview } from "./types.ts" */
/** @typedef {Pick<ReturnType<typeof import('./controller.cjs').controller>, 'inspectAll' | 'inspectItem' | 'read' | 'cancel'>} Inspector */

/** @param {string} s */
const printable = s => s.replace(/[\x00-\x09\x0b-\x1f\x7f-\x9f\p{Bidi_Control}\p{Cs}\u2028\u2029]/gu, " ");
/** @param {string} s */
const line = s => printable(stripTerminalSequences(s.slice(0, 512))).replace(/\s+/gu, " ").trim();
/** @param {Item} x */
const live = x => x.kind === "job" ? x.state !== "finished" : x.state === "waiting" || x.state === "ready";
/** @param {Item} x */
const actionable = x => x.kind === "job" ? x.state === "starting" || x.state === "running" : live(x) && !x.proposed;

// Waiting exit watches are reached from their job. Once ready, cancelled or
// orphaned they have a row of their own, independent of the job's lifetime.
/** @param {Item[]} items @param {Inspector} c */
function group(items, c) {
  /** @type {Item[]} */ const active = [];
  /** @type {Item[]} */ const history = [];
  for (let i = items.length - 1; i >= 0; i--) {
    const x = items[i];
    if (x.state === "waiting" && x.jobId) {
      const job = c.inspectItem(x.jobId);
      if (job?.kind === "job" && live(job) && job.link === x.id) continue;
    }
    (live(x) ? active : history).push(x);
  }
  return { rows: active.concat(history), count: active.length };
}

/** @param {Item} x @param {Theme} theme */
function status(x, theme) {
  const wake = x.kind === "watch";
  const reason = wake ? x.outcome : x.reason;

  if (x.state === "cancelled" || reason === "cancelled") return [theme.fg("muted", "○"), "cancelled"];
  if (wake && x.deliveryError) return [theme.fg("error", "✗"), "/jobs retry"];
  if (reason === "timeout") return [theme.fg("warning", "◷"), "timeout"];
  if (reason?.endsWith("_error") || reason === "signal") return [theme.fg("error", "✗"), !wake && x.signal || reason.replace("_", " ")];
  if (wake) {
    if (x.state === "submitted" && x.jobId) return [theme.fg("muted", "↗"), "delivered"];
    if (x.state === "submitted") return [theme.fg("success", "✓"), reason === "match" ? "matched" : "delivered"];
    return [theme.fg("thinkingHigh", "◉"), x.state === "ready" ? "ready" : x.jobId ? "on exit" : `every ${x.interval}s`];
  }
  if (live(x)) return [theme.fg("accent", "▶"), x.state];
  if (x.exitCode === 0) return [theme.fg("success", "✓"), "done"];
  return [theme.fg("error", "✗"), x.exitCode == null ? "failed" : `exit ${x.exitCode}`];
}

// Only the explicitly opened info page wraps. Don't ellipsize a copyable ID
// or path, or segment a whole output tail on every resize.
/** @param {Item} x @param {number} width */
function info(x, width) {
  const fields = [x.id];
  if (x.deadlineAt) fields.push(`Time limit: ${(x.deadlineAt - x.startedAt) / 1000}s`);
  if (x.kind === "watch") {
    if (x.jobId) fields.push("Linked job", x.jobId);
    else fields.push("Tool", line(x.source));
    if (x.jobFile) fields.push("Job output", x.jobFile);
  } else if (x.link) fields.push("Exit watch", x.link);
  if (x.file) fields.push(x.kind === "job" ? "Output file" : "Evidence file", x.file);
  const rows = [], segments = new Intl.Segmenter(undefined, { granularity: "grapheme" });
  for (const field of fields) {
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
  const { cell, elapsed, hints } = await loadActivity();
  return ctx.ui.custom((tui, theme, keys, done) => {
    const hint = hints(keys);
    /** @type {Item[]} */ let items = [];
    /** @type {string | undefined} */ let warning;
    /** @type {string[] | undefined} */ let lines;
    /** @type {string[]} */ let body = [];
    /** @type {string[] | undefined} */ let infoRows;
    // Keep at most two pages of unselected rows across keyboard navigation.
    /** @type {Map<number, string>} */ const cache = new Map();
    let index = 0, count = 0, width = 0, height = 0, page = 1, scroll = 0;
    /** @type {string | undefined} */ let detail;
    let showInfo = false, confirm = false, follow = true, disposed = false;
    /** @type {number | string | undefined} */ let stamp;
    let truncated = false, incomplete = false, saved = 0, length = 0, column = 0, tick = 0, readAt = 0;
    /** @type {string | undefined} */ let outcome;
    const current = () => items[index] && c.inspectItem(detail ?? items[index].id);
    /** @param {Item} item */
    function linked(item) {
      const id = item.kind === "job" ? item.link : item.jobId;
      return id ? c.inspectItem(id) : undefined;
    }
    function invalidate() { lines = infoRows = undefined; cache.clear(); }
    function paint() { lines = undefined; tui.requestRender(); }
    /** @param {string} [id] */
    function open(id) {
      detail = id;
      showInfo = confirm = truncated = incomplete = false;
      outcome = undefined;
      follow = true;
      stamp = infoRows = undefined;
      scroll = column = 0;
      body = [];
    }
    function update() {
      if (disposed) return;
      const id = detail ?? items[index]?.id;
      const snapshot = c.inspectAll();
      warning = snapshot.warning;
      ({ rows: items, count } = group(snapshot.items, c));
      index = id ? items.findIndex(x => x.id === id) : 0;
      if (index < 0 && detail) {
        const watch = c.inspectItem(detail);
        if (watch?.kind === "watch") index = items.findIndex(x => x.id === watch.jobId);
      }
      if (index < 0) { index = 0; open(); }
      const item = current();
      if (confirm && (!item || !actionable(item))) confirm = false;
      invalidate();
      tui.requestRender();
    }
    function dispose() {
      if (disposed) return;
      disposed = true;
      off();
    }
    const off = events.on(CHANGED, s => {
      if (s && typeof s === "object" && "sessionId" in s && s.sessionId === ctx.sessionManager.getSessionId()) update();
    });
    update();
    return {
      capturesViewportInput: true, dispose, invalidate,
      render(w) {
        const h = tui.terminal?.rows ?? 24, item = detail ? current() : undefined;
        // The existing activity widget already requests frames for live work.
        // Bytes advance even for a split UTF-8 character; cursor need not.
        const version = item && (item.kind === "job" ? item.bytes ?? 0 : item.evidence ?? "");
        const now = count && (item ? live(item) : index < count + page) ? Date.now() : 0;
        // Spinners and streaming text can repaint much faster than the old
        // 250 ms poll. Never decode faster, except on open/resume or finality.
        const changed = item && !showInfo && stamp !== version && (stamp === undefined || !live(item) || item.kind === "watch"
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
        /** @param {string} left @param {string} right */
        function pair(left, right) {
          const space = w - visibleWidth(right) - 1;
          return space < 7 ? truncateToWidth(left, w, "…") : cell(left, space) + " " + theme.fg("dim", right);
        }
        /** @param {Item} x @param {boolean} selected */
        function row(x, selected) {
          const [mark, state] = status(x, theme);
          const label = line(x.label || "") || (x.kind === "job" ? shortId(x.id) || "Job" : x.jobId ? "Exit watch" : line(x.source));
          const prefix = detail ? "" : selected ? theme.fg("accent", "› ") : "  ";
          const name = theme.fg(selected ? "accent" : "text", label);
          const watch = x.kind === "job" && live(x) ? linked(x) : undefined;
          const wake = watch?.state === "waiting";
          const badge = wake ? theme.fg("thinkingHigh", " ◉") : "";
          const stats = [];
          if (w >= 64 && x.kind === "job" && x.bytes) stats.push(bytes(x.bytes));
          if (w >= 48 && x.startedAt && (x.endedAt || now)) stats.push(elapsed((x.endedAt ?? now) - x.startedAt));
          if (w >= 36 && x.deadlineAt && actionable(x)) stats.push(elapsed(x.deadlineAt - now + 999) + " left");
          if (wake && w >= 36) stats.push(watch.deadlineAt && w >= 68 ? "wake " + elapsed(watch.deadlineAt - now + 999) + " left" : "on exit");
          stats.push(state);
          return pair(prefix + mark + badge + " " + (detail ? theme.bold(name) : name), stats.join("  "));
        }
        /** @param {string} s */
        const clip = s => truncateToWidth(s, w, "…");
        if (warning) rows.push(clip(theme.fg("warning", line(warning))));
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
          if (!items.length) rows.push(clip(theme.fg("muted", "No activity on this branch")));
          help = !items.length ? "Esc close" : compact ? "↑↓  Enter inspect  Esc close" : "↑↓ select  Enter inspect  Esc close  PgUp/Dn page";
        } else {
          rows.push(row(item, true));
          const job = item.kind === "job";
          if (changed) {
            const result = /** @type {ReadPreview} */ (c.read({ id: item.id }));
            stamp = version;
            readAt = now;
            truncated = !!result.truncated;
            const exit = !job && item.jobId && linkedExit({ source: 'job', linkedJobId: item.jobId, evidence: result.evidence });
            if (exit) {
              truncated ||= !!exit.truncated;
              incomplete = !!exit.outputIncomplete;
              outcome = exit.signal ? line(String(exit.signal)) : Number.isInteger(exit.exitCode) ? 'exit ' + exit.exitCode
                : line(String(exit.reason || 'unknown'));
              if (exit.error || exit.outputFileError) outcome += ' · ' + line(String(exit.error || exit.outputFileError));
            }
            const output = exit && typeof exit.output === 'string' ? exit.output : result.output || result.evidence;
            // Escape sequences can span lines. Strip those first, but process
            // Unicode controls only for rows that actually reach the viewport.
            body = stripTerminalSequences(output || (job ? "(no output)" : "(no evidence)")).split("\n");
            if (body.at(-1) === "") body.pop();
          }
          const error = item.fileError || (job ? item.error : item.state === "ready" && item.deliveryError);
          if (error) rows.push(clip(theme.fg("error", line(error))));
          if (outcome) rows.push(clip(theme.fg(outcome === 'exit 0' ? 'success' : 'error', 'Job · ' + outcome)));
          if (!showInfo && (truncated || incomplete || (job && item.incomplete))) {
            const issues = [];
            if (incomplete || (job && item.incomplete)) issues.push("Output incomplete");
            if (truncated) issues.push(job || outcome ? "Truncated · latest output" : "Truncated · first part");
            rows.push(clip(theme.fg("warning", issues.join(" · "))));
          }
          page = Math.max(1, budget - rows.length - 2);
          const content = showInfo ? (infoRows ??= info(item, w)) : body;
          length = content.length;
          const end = Math.max(0, length - page);
          scroll = follow && job && !showInfo ? end : Math.min(scroll, end);
          const mode = showInfo ? "Info" : !job ? "Evidence" : !live(item) ? "Output" : follow ? "Following" : "Paused";
          const pan = column && !showInfo ? " · col " + (column + 1) : "";
          rows.push(pair(theme.fg("muted", mode + pan), `${scroll + 1}–${Math.min(length, scroll + page)}/${length}`));
          for (let i = scroll; i < Math.min(length, scroll + page); i++) {
            const value = printable(content[i]);
            rows.push(theme.fg("text", clip(pan ? sliceByColumn(value, column, w, true) : value)));
          }
          const action = actionable(item) ? job ? "  x stop" : "  x cancel" : "";
          const path = item.file || (!job && item.jobFile);
          const toggle = job && live(item) ? follow ? "  f pause" : "  f follow" : "";
          const link = linked(item) ? job ? "  w watch" : "  w job" : "";
          const controls = (w >= 68 ? "  ←→ pan" : "") + toggle + action + link + (path ? "  i path" : "  i info");
          help = showInfo ? "↑↓ scroll  Esc back" : w >= controls.length + 20 ? "↑↓ scroll" + controls + "  Esc back"
            : w >= controls.length + 7 ? "↑↓" + controls + "  Esc" : "↑↓" + controls.replace(/ [a-z]+(?=  |$)/g, "") + "  Esc";
        }
        if (confirm && item) {
          const job = item.kind === "job";
          const prompt = w < 24 ? job ? "Stop? y/n" : "Cancel? y/n"
            : job ? w < 42 ? "Stop job + wake? y/n" : "Stop process group and cancel wake? y / n" : "Cancel wake only? y / n";
          rows.push(clip(theme.fg("warning", prompt)));
        } else rows.push(clip(theme.fg("dim", hint(help))));
        return lines = rows;
      },
      handleInput(data) {
        const item = current();
        if (confirm) {
          confirm = false;
          if (data === "y" && item && actionable(item)) c.cancel({ id: item.id });
        } else if (keys.matches(data, "tui.select.cancel")) {
          if (showInfo) { showInfo = false; scroll = saved; }
          else if (detail) open();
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
            else if (body.slice(scroll, scroll + page).some(s => visibleWidth(printable(s)) > column + width)) column += step;
          } else if (!detail && keys.matches(data, "tui.select.confirm")) open(item.id);
          else if (detail && !showInfo && data === "w") {
            const other = linked(item);
            if (other) {
              open(other.id);
              const i = items.findIndex(x => x.id === other.id);
              if (i >= 0) index = i;
            }
          } else if (detail && data === "i") {
            if (!showInfo) saved = scroll;
            showInfo = !showInfo;
            scroll = showInfo ? 0 : saved;
          } else if (detail && !showInfo && data === "f" && item.kind === "job" && live(item)) {
            follow = !follow;
            if (follow) readAt = -Infinity;
          }
          else if (detail && !showInfo && data === "x" && actionable(item)) confirm = true;
          else return;
        } else return;
        paint();
      },
    };
  });
}

exports.inspect = inspect;
