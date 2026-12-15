"use strict";
const { Text, TruncatedText, stripTerminalSequences, truncateToWidth, visibleWidth } = require("./host.cjs");
const { clean } = require("./notices.cjs");
const { DEFAULT_MAX_BYTES } = require("./output.cjs");

/** @import { Theme, ToolRenderers } from "@earendil-works/pi-coding-agent" */
/** @typedef {Record<string, unknown>} Fields */

/** @param {string} text */
const display = (text) => clean(stripTerminalSequences(text));

/** @param {unknown} value */
const oneLine = value => typeof value === "string" ? display(value).replace(/\s+/gu, " ").trim() : "";

// Show problems first, even when a batch is clipped to a narrow terminal.
const marks = /** @type {const} */ ({
  failed: ["error", "✗"], "timed out": ["warning", "◷"], cancelled: ["muted", "○"],
  unknown: ["dim", "?"], match: ["accent", "◆"], success: ["success", "✓"],
});

/** @param {Record<string, unknown>} v @returns {keyof typeof marks} */
function outcome(v) {
  if (v.error) return "failed";
  switch (v.outcome ?? v.reason) {
    case "timeout": return "timed out";
    case "cancelled": return "cancelled";
    case "match": return "match";
    case "signal": case "start_error": case "cleanup_error": case "tool_error": case "check_error": return "failed";
    case "exit": {
      // Full and shortened job notices both keep exit metadata in JSON evidence.
      let job = v;
      if (v.source === "job" && typeof v.evidence === "string") {
        try { job = JSON.parse(v.evidence); } catch { return "unknown"; }
      }
      if (job?.signal || job?.error) return "failed";
      if (!Number.isInteger(job?.exitCode)) return "unknown";
      return job.exitCode === 0 ? "success" : "failed";
    }
    default: return "unknown";
  }
}

/** @param {string} content @param {Theme} theme @param {number} [durationMs] */
function noticeSummary(content, theme, durationMs) {
  const [, ...rows] = content.split("\n"); // Skip provenance.
  if (!rows.length) rows.push("");
  const counts = new Map();
  let label = "Background";
  for (const row of rows) {
    let status = "unknown";
    try {
      const v = JSON.parse(row);
      if (rows.length === 1) label = oneLine(v.label) || oneLine(v.source) || label;
      status = outcome(v);
    } catch { /* Count malformed rows as unknown. */ }
    counts.set(status, (counts.get(status) ?? 0) + 1);
  }
  const parts = [];
  for (const [status, [color, icon]] of Object.entries(marks)) {
    const count = counts.get(status);
    if (count) parts.push(theme.fg(color, icon) + " " + theme.fg("muted", rows.length === 1 ? label : String(count)));
  }
  if (rows.length === 1 && valid(durationMs)) return parts[0] + theme.fg("dim", ` · ${elapsed(durationMs)}`);
  const total = parts.length > 1 ? ` · ${rows.length}` : "";
  return parts.join("  ") + (rows.length > 1 ? theme.fg("muted", total + " background results") : "");
}

/** @param {unknown} n @returns {n is number} */
const valid = n => typeof n === "number" && Number.isSafeInteger(n) && n >= 0;

// Cards also render outside the interactive roster (RPC and saved sessions).
/** @param {number} ms */
const elapsed = ms => Math.floor(ms / 60000) + ':' + String(Math.floor(ms / 1000) % 60).padStart(2, '0');

/** @param {number} n */
function bytes(n) {
  const units = ["B", "KiB", "MiB", "GiB", "TiB", "PiB"];
  let i = 0;
  while (n >= 1024) { n /= 1024; i++; }
  return Number(n.toFixed(1)) + " " + units[i];
}

/** @param {Fields} v @param {Fields} args @param {number} [readAt] */
function readStats(v, args, readAt) {
  const end = v.endedAt ?? readAt;
  const ms = v.durationMs ?? (valid(end) && valid(v.startedAt) ? end - v.startedAt : undefined);
  const fields = valid(ms) ? [elapsed(ms)] : [];
  // The byte cursor is absolute even when the preview was clipped. The shared
  // "new" cursor has no input offset: only count an intact returned slice.
  const total = v.bytes ?? v.cursor;
  if (valid(total)) fields.push(bytes(total));
  const delta = valid(args.cursor) && valid(v.cursor) ? v.cursor - args.cursor
    : args.view === "new" && !v.truncated && typeof v.output === "string" ? Buffer.byteLength(v.output) : undefined;
  if (valid(delta)) fields.push(delta ? "+" + bytes(delta) : "no new output");
  return fields;
}

const icons = /** @type {const} */ ({
  ...marks, running: ["accent", "▶"], watch: ["accent", "◉"], launched: ["accent", "↗"], pending: ["dim", "…"],
});

/** @param {Theme} theme @param {keyof typeof icons} status @param {string} name @param {string[]} [fields] */
function row(theme, status, name, fields = []) {
  const [color, icon] = icons[status];
  const suffix = fields.length ? theme.fg("dim", " · " + fields.join(" · ")) : "";
  const prefix = theme.fg(color, icon) + " ";
  const reserved = visibleWidth(prefix + suffix);
  let columns = -1;
  /** @type {string[] | undefined} */ let lines;
  return {
    invalidate() { lines = undefined; },
    /** @param {number} width */
    render(width) {
      if (lines && width === columns) return lines;
      const label = truncateToWidth(name, Math.max(8, width - reserved), "…");
      lines = [truncateToWidth(prefix + theme.fg("muted", label) + suffix, width)];
      columns = width;
      return lines;
    },
  };
}

const empty = { invalidate() {}, render: () => [] };
const titles = { run: "Job", watch: "Watch", list: "Background", read: "Read", cancel: "Cancel" };

/** @param {keyof typeof titles} key @param {(id: string) => string | undefined} lookup @returns {ToolRenderers} */
function renderers(key, lookup) {
  /** @param {Fields} args */
  function callName(args) {
    const id = args.id ?? args.jobId;
    return oneLine(args.label) || oneLine(args.tool) || (typeof id === "string" && oneLine(lookup(id))) || titles[key];
  }
  return {
    renderShell: "self",
    // Pi renders both slots on every update. Give the one collapsed line to
    // the call while pending, then to the result (including on session replay).
    renderCall(input, theme, context) {
      const args = /** @type {Fields} */ (input ?? {});
      if (context.expanded) {
        const lines = Object.entries(args).map(([k, v]) => k + ": " + (typeof v === "string" ? v : JSON.stringify(v)));
        return new Text(theme.fg("toolTitle", "background_" + key) + "\n" + display(lines.join("\n")), 0, 0);
      }
      if (!context.isPartial) return empty;
      return row(theme, "pending", callName(args));
    },
    renderResult(result, options, theme, context) {
      const state = context.state ?? {};
      // Freeze a live read at result arrival, even when initially expanded.
      // Replay has no observation time; context.durationMs times the tool, not the job.
      if (key === "read" && !options.isPartial && context.executionStarted) state.readAt ??= Date.now();
      const text = result.content?.find(b => b.type === "text")?.text ?? "";
      if (options.expanded) return new Text(display(text || JSON.stringify(result.structuredContent) || ""), 0, 0);
      if (options.isPartial) return empty;
      const args = /** @type {Fields} */ (context.args ?? {});
      if (context.isError) return row(theme, "failed", callName(args));
      // Pi's ToolExecutionComponent forwards only content and details.
      let value = result.structuredContent;
      if (value == null && result.content?.length === 1 && text &&
          text.length <= DEFAULT_MAX_BYTES && Buffer.byteLength(text) <= DEFAULT_MAX_BYTES) {
        try { value = JSON.parse(text); } catch { /* Leave unrecognized output for expansion. */ }
      }
      const v = /** @type {Fields} */ (value);
      if (key === "list" && Array.isArray(v?.items)) {
        const n = v.items.length;
        return new TruncatedText(theme.fg("muted", n === 1 ? "1 activity" : n + " activities"));
      }
      if (!v || typeof v.id !== "string" || !v.id) return row(theme, "unknown", callName(args));
      // Status and cancellation intentionally carry no label. Resolve once
      // while the record exists, never show an opaque handle as a fallback.
      const name = state.name ??= oneLine(v.label) || oneLine(args.label) || oneLine(lookup(v.id)) ||
        oneLine(v.source) || oneLine(args.tool) ||
        (v.kind === "watch" || key === "watch" ? "Watch" : "Job");
      if (key === "run") return row(theme, "launched", name);
      if (key === "watch") return row(theme, "watch", name);
      if (key === "cancel") return row(theme, v.changed ? "cancelled" : "unknown", name, [oneLine(v.state)]);

      const fields = readStats(v, args, v.state === "running" || v.state === "waiting" ? state.readAt : undefined);
      if (v.state === "cancelled") return row(theme, "cancelled", name, fields);
      if (v.error || v.reason || v.outcome) {
        const error = oneLine(v.error);
        if (error && !error.includes(name) && !error.includes(v.id)) fields.push(truncateToWidth(error, 48, "…"));
        return row(theme, outcome(v), name, fields);
      }
      if (v.state === "waiting") return row(theme, "watch", name, fields);
      if (v.state === "starting" || v.state === "stopping" || v.state === "draining")
        return row(theme, "running", name, [v.state, ...fields]);
      return row(theme, v.state === "running" ? "running" : "unknown", name, fields);
    },
  };
}

module.exports = { display, noticeSummary, renderers };
