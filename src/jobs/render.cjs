"use strict";
const { Text, stripTerminalSequences, truncateToWidth, visibleWidth, wrapTextWithAnsi } = require("./host.cjs");
const { clean } = require("./notices.cjs");
const { DEFAULT_MAX_BYTES } = require("./output.cjs");

/** @import { Theme, ToolRenderers } from "@earendil-works/pi-coding-agent" */
/** @typedef {Record<string, unknown>} Fields */

/** @param {string} text */
const display = (text) => clean(stripTerminalSequences(text)).replace(/\p{Bidi_Control}/gu, " ");

/** @param {unknown} value */
const oneLine = value => typeof value === "string" ? display(value.slice(0, 512)).replace(/\s+/gu, " ").trim() : "";

// Show problems first, even when a batch is clipped to a narrow terminal.
const marks = /** @type {const} */ ({
  failed: ["error", "✗"], "timed out": ["warning", "◷"], cancelled: ["muted", "○"],
  unknown: ["dim", "?"], success: ["success", "✓"],
});

/** @param {Fields} v @returns {keyof typeof marks} */
function outcome(v) {
  if (v.error) return "failed";
  switch (v.reason) {
    case "timeout": return "timed out";
    case "cancelled": return "cancelled";
    case "completed": return "success";
    case "script_error": case "signal": case "start_error": case "cleanup_error": return "failed";
    case "exit":
      if (v.signal) return "failed";
      if (!Number.isInteger(v.exitCode)) return "unknown";
      return v.exitCode === 0 ? "success" : "failed";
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
      if (rows.length === 1) label = oneLine(v.label) || shortId(v.id) || label;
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
  // The byte cursor is absolute even when the preview was clipped.
  const total = v.bytes ?? v.cursor;
  if (valid(total)) fields.push(bytes(total));
  const delta = valid(args.cursor) && valid(v.cursor) ? v.cursor - args.cursor : undefined;
  if (valid(delta)) fields.push(delta ? "+" + bytes(delta) : "no new output");
  return fields;
}

const icons = /** @type {const} */ ({
  ...marks, title: ["toolTitle", ""], plain: ["muted", ""], warning: ["warning", "!"],
  running: ["accent", "▶"], wake: ["accent", "◉"], launched: ["accent", "↗"], pending: ["dim", "…"],
});

// Result text is capped by the tool. Bound foreign/replayed values before doing JSON work as well.
/** @param {unknown} text */
function parse(text) {
  if (typeof text === "string" && text && text.length <= DEFAULT_MAX_BYTES && Buffer.byteLength(text) <= DEFAULT_MAX_BYTES) {
    try { return JSON.parse(text); } catch { /* Still display the original on expansion. */ }
  }
}

/** @param {Fields} v */
function reason(v) {
  switch (v.reason) {
    case "timeout": return "job timed out";
    case "exit": case "signal":
      if (typeof v.signal === "string" && /^SIG[A-Z0-9]{1,14}$/.test(v.signal)) return v.signal;
      if (Number.isInteger(v.exitCode)) return "exit " + v.exitCode;
      return v.reason === "signal" ? "signal" : "exited";
    case "cancelled": return "cancelled";
    case "completed": return "completed";
    case "script_error": return "script failed";
    case "start_error": return "start failed";
    case "cleanup_error": return "cleanup failed";
    default: return "";
  }
}

/** @param {unknown} wake */
function wakeText(wake) {
  switch (wake) {
    case "enabled": return "wake on exit";
    case "pending": return "wake pending";
    case "sent": return "wake sent";
    case "off": return "wake off";
    default: return "";
  }
}

/** @param {unknown} end @param {number | undefined} at */
function remaining(end, at) {
  return valid(end) && valid(at) ? elapsed(Math.max(0, end - at + 999)) + " left" : "";
}

/** @param {Theme} theme @param {keyof typeof icons} status @param {string} name
 * @param {string[]} [fields] @param {import("@earendil-works/pi-tui").Component} [body] @param {number} [until] */
function row(theme, status, name, fields = [], body, until) {
  const [color, icon] = icons[status];
  let columns = -1, second = -1;
  /** @type {string[] | undefined} */ let lines;
  return {
    invalidate() { lines = undefined; body?.invalidate(); },
    /** @param {number} width */
    render(width) {
      // Only a pending executing read samples the wall clock, and only on an existing Pi redraw.
      const tick = until ? Math.max(0, Math.ceil((until - Date.now()) / 1000)) : 0;
      if (lines && width === columns && tick === second) return lines;
      columns = width;
      second = tick;
      const prefix = icon ? theme.fg(color, icon) + " " : "";
      const space = width - visibleWidth(prefix);
      let suffix = "";
      const parts = until ? ["wait " + elapsed(tick * 1000) + (space >= 22 ? " left" : "")] : fields;
      for (const field of parts) {
        const next = suffix + " · " + field;
        if (suffix && visibleWidth(next) > space - 8) break;
        suffix = next;
      }
      const label = truncateToWidth(name, Math.max(4, space - visibleWidth(suffix)), "…");
      lines = [truncateToWidth(prefix + theme.fg(status === "title" ? "toolTitle" : "muted", label) +
        (suffix ? theme.fg("dim", suffix) : ""), width, "…")];
      if (body && width > 0) for (const line of body.render(width))
        lines.push(visibleWidth(line) > width ? truncateToWidth(line, width, "…") : line);
      return lines;
    },
  };
}

/** @type {string[]} */ const noLines = [];
const empty = { invalidate() {}, render: () => noLines };
const titles = { run: "Job", watch: "Wake", list: "Jobs", read: "Read", cancel: "Cancel" };
/** @typedef {keyof typeof titles} Key */

// Ctrl+O keeps the complete command available without disclosing it on collapse.
/** @param {Theme} theme @param {Fields} args */
function inputs(theme, args) {
  const lines = [];
  for (const [k, v] of Object.entries(args)) {
    const value = typeof v === "object" && v !== null ? "(invalid)" : String(v);
    lines.push(theme.fg("dim", oneLine(k) + ": ") + display(value));
  }
  return new Text(lines.join("\n"), 0, 0);
}

const previewRows = 16, previewBytes = 4096;
// Bound before sanitizing or wrapping. Keep output tails and error heads, without splitting UTF-8.
/** @param {string} value @param {boolean} tail */
function preview(value, tail) {
  let s = tail ? value.slice(-previewBytes) : value.slice(0, previewBytes);
  if (Buffer.byteLength(s) > previewBytes) {
    const buf = Buffer.from(s);
    let cut = tail ? buf.length - previewBytes : previewBytes;
    while ((buf[cut] & 0xc0) === 0x80) cut += tail ? 1 : -1;
    s = tail ? buf.toString("utf8", cut) : buf.toString("utf8", 0, cut);
  }
  // Avoid splitting thousands of short lines just to display a handful.
  let i = tail ? s.length - Number(s.endsWith("\n")) : -1;
  for (let n = 0; n < previewRows; n++) {
    if (tail && !i) return s;
    i = tail ? s.lastIndexOf("\n", i - 1) : s.indexOf("\n", i + 1);
    if (i < 0) return s;
  }
  return tail ? s.slice(i + 1) : s.slice(0, i + 1);
}
// The outer row already caches and clips. Avoid Text’s padding and cache for these bounded lines.
/** @param {string[]} lines @param {number} width */
function wrap(lines, width) {
  return lines.flatMap(line => visibleWidth(line) <= width ? line : wrapTextWithAnsi(line, width));
}
/** @param {Theme} theme @param {Fields} v @param {string} text */
function expand(theme, v, text) {
  /** @type {string[]} */ const lines = [];
  let clipped = false;
  const tail = typeof v?.output === "string";
  let payload = v?.output;
  let title = "Output";
  if (!v || typeof v !== "object" || (!v.id && !Array.isArray(v.items))) {
    payload = text;
    title = "Result";
  } else if (Array.isArray(v.items)) {
    if (v.warning) lines.push(theme.fg("warning", oneLine(v.warning)));
    for (const item of v.items.slice(0, previewRows)) {
      if (!item) continue;
      lines.push([oneLine(item.label), oneLine(item.state), wakeText(item.wake),
        item.deliveryError && theme.fg("warning", "/jobs retry"),
        theme.fg("dim", oneLine(item.id))].filter(Boolean).join(" · "));
    }
    clipped = v.items.length > previewRows || !!v.omitted;
    if (v.next) lines.unshift(theme.fg("dim", "next: ") + oneLine(v.next));
  } else if (text && text.length <= 512 && payload == null && !v.error && !v.deliveryError) {
    // Keep the compact, copyable wire record for handle-only and status results.
    lines.push(theme.fg("dim", display(text)));
  } else {
    for (const k of ["error", "deliveryError", "outputFileError", "outputFile", "id"]) {
      if (!v[k]) continue;
      const color = k === "id" ? "dim" : k === "outputFile" ? "accent" : "error";
      lines.push(theme.fg(color, k + ": ") + oneLine(v[k]));
    }
    const stats = [];
    for (const k of ["state", "wake", "reason", "exitCode", "signal", "durationMs", "cursor", "bytes", "outputIncomplete"]) {
      const value = v[k];
      if (value == null || value === false || typeof value === "object" || (k === "bytes" && value === v.cursor)) continue;
      stats.push(k + ": " + (typeof value === "string" ? oneLine(value) : value));
    }
    if (stats.length) lines.push(theme.fg("dim", stats.join("  ")));
  }
  let content = "";
  if (typeof payload === "string") {
    const slice = preview(payload, tail);
    clipped ||= !!v?.truncated || slice.length < payload.length;
    content = display(slice).replace(/\n$/, "");
  }
  return {
    invalidate() {},
    /** @param {number} width */
    render(width) {
      const metadata = wrap(lines, Math.max(8, width));
      const result = metadata.slice(0, previewRows);
      let more = clipped || result.length < metadata.length;
      if (typeof payload === "string") {
        const limit = width * previewRows;
        const sample = tail ? content.slice(-limit).replace(/^[\uDC00-\uDFFF]/u, "")
          : content.slice(0, limit).replace(/[\uD800-\uDBFF]$/u, "");
        const rows = wrap((sample || "(empty)").split("\n"), width);
        more ||= sample.length < content.length || rows.length > previewRows;
        result.push(theme.fg("accent", title), ...(tail ? rows.slice(-previewRows) : rows.slice(0, previewRows)));
      }
      if (more) result.push(theme.fg("warning", "Truncated · /jobs"));
      return result;
    },
  };
}

// Distinguish unlabeled runs without treating arbitrary arguments as display text.
/** @param {unknown} id */
function shortId(id) {
  const match = typeof id === "string" && /^job_([0-9a-f]{6})[0-9a-f]{2}-/i.exec(id);
  return match ? "Job #" + match[1] : "";
}

/** @param {Key} key @param {(id: string) => Fields | undefined} lookup @returns {ToolRenderers} */
function renderers(key, lookup) {
  /** @param {Fields} args @param {boolean} live */
  function callName(args, live) {
    const id = args.id;
    return oneLine(args.label) || (live && typeof id === "string" && oneLine(lookup(id)?.label)) || shortId(id) || titles[key];
  }
  return {
    renderShell: "self",
    renderCall(input, theme, context) {
      const args = /** @type {Fields} */ (input ?? {});
      const { state = {}, isPartial, expanded, lastComponent } = context;
      if (!expanded && !isPartial) { state.call = undefined; return empty; }
      const waiting = key === "read" && isPartial && context.executionStarted && valid(args.waitSeconds) && args.waitSeconds > 0;
      const until = waiting ? (state.until ??= Date.now() + Number(args.waitSeconds) * 1000) : undefined;
      const prev = state.call;
      if (lastComponent && prev?.component === lastComponent && prev.args === args && prev.theme === theme &&
          prev.expanded === expanded && prev.until === until && (context.argsComplete || context.executionStarted)) return lastComponent;
      const component = expanded ? row(theme, "title", "job_" + key, [], inputs(theme, args), until)
        : row(theme, "pending", callName(args, context.executionStarted), [], undefined, until);
      state.call = { args, theme, expanded, until, component };
      return component;
    },
    renderResult(result, options, theme, context) {
      if (options.isPartial) return empty;
      const { state = {}, lastComponent, isError } = context;
      const args = /** @type {Fields} */ (context.args ?? {});
      const text = result.content?.[0]?.type === "text" ? result.content[0].text : "";
      const structured = result.structuredContent;
      // Pi rebuilds the result wrapper on display updates and normally omits structuredContent.
      // Cache the bounded decode and observation independently of width, theme and expansion.
      let snapshot = state.snapshot;
      if (!snapshot || snapshot.text !== text || snapshot.structured !== structured || snapshot.isError !== isError) {
        const v = isError ? undefined : structured ?? (result.content?.length === 1 ? parse(text) : undefined);
        const meta = context.executionStarted && typeof v?.id === "string" ? lookup(v.id) : undefined;
        snapshot = state.snapshot = { text, structured, isError, v, meta: meta ?? {},
          at: context.executionStarted && key === "read" ? Date.now() : undefined };
      }
      if (lastComponent && lastComponent === snapshot.component && snapshot.theme === theme &&
          snapshot.expanded === options.expanded && snapshot.args === args) return lastComponent;
      const { v, meta, at } = snapshot;
      const details = options.expanded ? expand(theme, v, text) : undefined;
      /** @param {keyof typeof icons} status @param {string} name @param {string[]} [fields] */
      function show(status, name, fields) {
        snapshot.theme = theme;
        snapshot.expanded = options.expanded;
        snapshot.args = args;
        return snapshot.component = row(theme, status, name, fields, details);
      }
      if (isError) {
        // Validation errors can echo the command. Show only known categories.
        const error = text.startsWith("unknown_handle:") ? "unknown or expired" : text.startsWith("invalid:") ? "invalid input"
          : text.startsWith("unavailable:") ? "unavailable" : "failed";
        return show("failed", snapshot.name ??= callName(args, context.executionStarted), [error]);
      }
      if (key === "list" && Array.isArray(v?.items)) {
        const n = v.items.length;
        let finished = 0, pending = 0;
        for (let i = 0; i < Math.min(n, 1024); i++) {
          const item = v.items[i];
          if (item?.state === "finished") item.wake === "pending" ? pending++ : finished++;
        }
        const running = n - finished - pending;
        const counts = [(!n || running) && running + (running === 1 ? " job" : " jobs"),
          pending && pending + (pending === 1 ? " wake pending" : " wakes pending"),
          finished && finished + " finished"].filter(Boolean).join(" · ");
        const fields = v.omitted && valid(v.omitted) ? ["+" + v.omitted + " more"] : v.next ? ["more"] : [];
        return v.warning ? show("warning", "Cleanup uncertain", [counts, ...fields]) : show("plain", counts, fields);
      }
      if (!v || typeof v.id !== "string" || !v.id) return show("unknown", snapshot.name ??= callName(args, context.executionStarted));
      const name = oneLine(v.label) || oneLine(meta.label) || oneLine(args.label) || shortId(v.id) || "Job";
      const fields = [];
      if (key === "run") {
        if (args.wakeOnExit === true) fields.push("wake on exit");
        if (valid(args.timeoutSeconds)) fields.push("job limit " + elapsed(args.timeoutSeconds * 1000));
        return show("launched", name, fields);
      }
      if (key === "watch") {
        fields.push(wakeText(v.wake));
        if (!v.changed) fields.push("unchanged");
        if (v.wake === "pending" && meta.deliveryError) fields.push("/jobs retry");
        return show(v.wake === "off" ? "cancelled" : "wake", name, fields);
      }
      if (key === "cancel") {
        if (!v.changed) fields.push("unchanged");
        else if (v.state === "finished" || v.state === "draining") fields.push("wake cancelled");
        fields.push(oneLine(v.state));
        return show("cancelled", name, fields);
      }
      const status = v.state;
      const deadline = remaining(meta.deadlineAt, at);
      const active = status === "starting" || status === "running" || status === "stopping" || status === "draining";
      const why = reason(v);
      if (why) fields.push(why);
      else if (status && status !== "running") fields.push(oneLine(status));
      if (v.error) {
        const error = oneLine(v.error);
        fields.push(/^(E[A-Z0-9_]{1,24}|spawn failed)$/.test(error) ? error : "error");
      }
      if (v.deliveryError) fields.push("/jobs retry");
      if (v.outputIncomplete) fields.push("incomplete");
      if (v.outputFileError) fields.push("file error");
      fields.push(...readStats(v, args, active ? at : undefined));
      if (active && valid(args.waitSeconds)) fields.push("wait elapsed");
      if (deadline && (status === "starting" || status === "running")) fields.push("job " + deadline);
      if (v.wake && v.wake !== "off") fields.push(wakeText(v.wake));
      if (v.truncated) fields.push("truncated");
      if (why || v.error) return show(outcome(v), name, fields);
      return show(active ? "running" : "unknown", name, fields);
    },
  };
}

module.exports = { bytes, display, noticeSummary, renderers, shortId };
