"use strict";
const { Text, stripTerminalSequences, truncateToWidth, visibleWidth } = require("./host.cjs");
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
  unknown: ["dim", "?"], match: ["accent", "◆"], success: ["success", "✓"],
});

/** @param {Fields} v @param {Fields | null} [exit] @returns {keyof typeof marks} */
function outcome(v, exit) {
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
        job = exit === undefined ? parse(v.evidence) : exit;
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
    : args.view === "new" && !v.truncated && typeof v.output === "string" && v.output.length <= DEFAULT_MAX_BYTES
      ? Buffer.byteLength(v.output) : undefined;
  if (valid(delta)) fields.push(delta ? "+" + bytes(delta) : "no new output");
  return fields;
}

const icons = /** @type {const} */ ({
  ...marks, title: ["toolTitle", ""], plain: ["muted", ""], warning: ["warning", "!"],
  running: ["accent", "▶"], watch: ["accent", "◉"], launched: ["accent", "↗"], pending: ["dim", "…"],
});

// Result text is capped by the tool. Bound foreign/replayed values before doing JSON work as well.
/** @param {unknown} text @param {number} [limit] */
function parse(text, limit = DEFAULT_MAX_BYTES) {
  if (typeof text === "string" && text && text.length <= limit && Buffer.byteLength(text) <= limit) {
    try { return JSON.parse(text); } catch { /* Still display the original on expansion. */ }
  }
}

/** @param {Fields} v */
function linkedExit(v) {
  if (v?.source !== "job" || !(v.linkedJobId || v.outcome === "exit" || v.outcome === "signal")) return;
  // The controller stores its full exit envelope, not the capped tool record.
  // One output byte may occupy six JSON characters after escaping.
  const data = parse(v.evidence, 7 * DEFAULT_MAX_BYTES);
  return data && typeof data === "object" && !Array.isArray(data) ? data : undefined;
}

/** @param {Fields} v @param {Fields | undefined} exit @param {Fields} meta */
function reason(v, exit, meta) {
  switch (v.outcome ?? v.reason) {
    case "timeout":
      if (v.kind === "job" || exit?.reason === "timeout" || meta.watchTimeout === false ||
          (v.linkedJobId && v.evidence && v.truncated)) return "job timed out";
      if (meta.watchTimeout || (v.kind === "watch" && v.evidence === "")) return "watch timed out";
      return "timed out";
    case "exit": case "signal": {
      const job = exit ?? v;
      if (typeof job.signal === "string" && /^SIG[A-Z0-9]{1,14}$/.test(job.signal)) return job.signal;
      if (Number.isInteger(job.exitCode)) return "exit " + job.exitCode;
      return (v.outcome ?? v.reason) === "signal" ? "signal" : "exited";
    }
    case "cancelled": return "cancelled";
    case "match": return "matched";
    case "start_error": return "start failed";
    case "cleanup_error": return "cleanup failed";
    case "check_error": return "check failed";
    case "tool_error": return "tool error";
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
const titles = { run: "Job", watch: "Watch", list: "Background", read: "Read", cancel: "Cancel" };
/** @typedef {keyof typeof titles} Key */

// Arguments are explicitly expanded, not a result preview. Keep the complete command and
// nested tool arguments available, and serialize the latter only once after execution.
/** @param {Theme} theme @param {Fields} args @param {Fields} state @param {boolean} stable */
function inputs(theme, args, state, stable) {
  const lines = [];
  for (const k of Object.keys(args)) {
    const v = args[k];
    let value;
    if (typeof v === "string") value = v;
    else if (stable && k === "args" && state.nested === v) value = state.json;
    else {
      try { value = JSON.stringify(v); } catch { value = "(unavailable)"; }
      if (stable && k === "args") { state.nested = v; state.json = value; }
    }
    lines.push(theme.fg("dim", oneLine(k) + ": ") + display(String(value)));
  }
  return new Text(lines.join("\n"), 0, 0);
}

const previewRows = 16, previewBytes = 4096;
// Bound before sanitizing or wrapping. Keep job tails and evidence heads, without splitting UTF-8.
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
/** @param {Theme} theme @param {Fields} v @param {Fields | undefined} exit @param {string} text */
function expand(theme, v, exit, text) {
  const lines = [];
  let clipped = false;
  const data = exit ?? v;
  const tail = typeof data?.output === "string";
  let payload = tail ? data.output : v?.evidence;
  let title = tail ? "Output" : "Evidence";
  if (!v || typeof v !== "object" || (!v.id && !Array.isArray(v.items))) {
    payload = text;
    title = "Result";
  } else if (Array.isArray(v.items)) {
    if (v.warning) lines.push(theme.fg("warning", oneLine(v.warning)));
    for (const item of v.items.slice(0, previewRows)) {
      if (!item) continue;
      lines.push([oneLine(item.label), oneLine(item.kind), oneLine(item.state), oneLine(item.outcome),
        theme.fg("dim", oneLine(item.id))].filter(Boolean).join(" · "));
    }
    clipped = v.items.length > previewRows || !!v.omitted;
    if (v.next) lines.unshift(theme.fg("dim", "next: ") + oneLine(v.next));
  } else if (text && text.length <= 512 && payload == null && !v.error) {
    // Keep the compact, copyable wire record for handle-only and status results.
    lines.push(theme.fg("dim", display(text)));
  } else {
    for (const record of exit ? [v, exit] : [v]) {
      for (const k of ["error", "outputFileError", "evidenceFileError", "outputFile", "evidenceFile", "id", "watchId",
        "linkedJobId", "jobId", "source", "state", "reason", "outcome", "exitCode", "signal", "cursor", "deadlineAt"]) {
        const value = record[k];
        if (value == null || typeof value === "object") continue;
        const color = /error$/i.test(k) ? "error" : k.endsWith("File") ? "accent" : "dim";
        const field = k === "deadlineAt" && valid(value) && value <= 8640000000000000
          ? new Date(value).toISOString() : oneLine(String(value));
        lines.push(theme.fg(color, k + ": ") + field);
      }
    }
  }
  const meta = new Text(lines.join("\n"), 0, 0);
  let content = "";
  if (typeof payload === "string") {
    const slice = preview(payload, tail);
    clipped ||= !!v?.truncated || !!exit?.truncated || slice.length < payload.length;
    content = display(slice).replace(/\n$/, "");
  }
  return {
    invalidate() { meta.invalidate(); },
    /** @param {number} width */
    render(width) {
      const metadata = meta.render(Math.max(8, width));
      const result = metadata.slice(0, previewRows);
      let more = clipped || result.length < metadata.length;
      if (typeof payload === "string") {
        const limit = width * previewRows;
        const sample = tail ? content.slice(-limit).replace(/^[\uDC00-\uDFFF]/u, "")
          : content.slice(0, limit).replace(/[\uD800-\uDBFF]$/u, "");
        const rows = new Text(sample || "(empty)", 0, 0).render(width);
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
  const match = typeof id === "string" && /^(job|watch)_([0-9a-f]{6})[0-9a-f]{2}-/i.exec(id);
  return match ? (match[1] === "job" ? "Job #" : "Watch #") + match[2] : "";
}

/** @param {Key} key @param {(id: string) => Fields | undefined} lookup @returns {ToolRenderers} */
function renderers(key, lookup) {
  /** @param {Fields} args @param {boolean} live */
  function callName(args, live) {
    const id = args.id ?? args.jobId;
    return oneLine(args.label) || oneLine(args.tool) || (live && typeof id === "string" && oneLine(lookup(id)?.label)) || shortId(id) || titles[key];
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
      const component = expanded ? row(theme, "title", "job_" + key, [], inputs(theme, args, state, !isPartial || context.executionStarted), until)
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
        snapshot = state.snapshot = { text, structured, isError, v, meta: meta ?? {}, exit: linkedExit(v),
          at: context.executionStarted && (key === "read" || key === "watch") ? Date.now() : undefined };
      }
      if (lastComponent && lastComponent === snapshot.component && snapshot.theme === theme &&
          snapshot.expanded === options.expanded && snapshot.args === args) return lastComponent;
      const { v, exit, meta, at } = snapshot;
      const details = options.expanded ? expand(theme, v, exit, text) : undefined;
      /** @param {keyof typeof icons} status @param {string} name @param {string[]} [fields] */
      function show(status, name, fields) {
        snapshot.theme = theme;
        snapshot.expanded = options.expanded;
        snapshot.args = args;
        return snapshot.component = row(theme, status, name, fields, details);
      }
      if (isError) {
        // Validation errors can echo the command, filter or nested arguments. Show only known categories.
        const error = text.startsWith("unknown_handle:") ? "unknown or expired" : text.startsWith("invalid:") ? "invalid input"
          : text.startsWith("unavailable:") ? "unavailable" : "failed";
        return show("failed", snapshot.name ??= callName(args, context.executionStarted), [error]);
      }
      if (key === "list" && Array.isArray(v?.items)) {
        const n = v.items.length;
        let jobs = 0, watches = 0, finished = 0;
        for (let i = 0; i < Math.min(n, 1024); i++) {
          const item = v.items[i];
          if (item?.kind === "job") item.state === "finished" ? finished++ : jobs++;
          if (item?.kind === "watch") item.state === "submitted" || item.state === "cancelled" ? finished++ : watches++;
        }
        const counts = jobs + watches + finished === n && n ? [jobs && jobs + (jobs === 1 ? " job" : " jobs"),
          watches && watches + (watches === 1 ? " watch" : " watches"), finished && finished + " finished"].filter(Boolean).join(" · ")
          : n + (n === 1 ? " activity" : " activities");
        const fields = v.omitted && valid(v.omitted) ? ["+" + v.omitted + " more"] : v.next ? ["more"] : [];
        return v.warning ? show("warning", "Cleanup uncertain", [counts, ...fields]) : show("plain", counts, fields);
      }
      if (!v || typeof v.id !== "string" || !v.id) return show("unknown", snapshot.name ??= callName(args, context.executionStarted));
      const name = oneLine(v.label) || oneLine(meta.label) || oneLine(args.label) || (v.source !== 'job' && oneLine(v.source)) ||
        oneLine(args.tool) || shortId(v.id) || (v.kind === "watch" || key === "watch" ? "Watch" : "Job");
      const fields = [];
      if (key === "run") {
        if (v.watchId) fields.push("wake on exit");
        if (valid(args.timeoutSeconds)) fields.push("job limit " + elapsed(args.timeoutSeconds * 1000));
        return show("launched", name, fields);
      }
      if (key === "cancel") {
        if (!v.changed) fields.push("unchanged");
        if (v.changed && v.kind === "job" && (v.state === "finished" || v.state === "draining")) fields.push("wake cancelled");
        fields.push(oneLine(v.state));
        return show("cancelled", name, fields);
      }
      const watch = key === "watch" || v.kind === "watch";
      const status = key === "watch" ? meta.state : v.state;
      const deadline = remaining(v.deadlineAt ?? meta.deadlineAt, at);
      if (key === "watch" || status === "waiting") {
        if (status && status !== "waiting") fields.push(status === "ready" ? "wake pending" : oneLine(status));
        else {
          if (args.jobId || v.linkedJobId) fields.push("on exit");
          else if (status === "waiting" && key === "read" && !v.intervalSeconds && !meta.interval) fields.push("waiting");
          const period = v.intervalSeconds ?? meta.interval ?? (args.tool ? args.intervalSeconds ?? 60 : undefined);
          if (valid(period)) fields.push("every " + period + "s");
          // Linking may reuse an older watch. The requested timeout is not its deadline.
          if (deadline) fields.push("watch " + deadline);
          else if (args.tool && valid(args.timeoutSeconds)) fields.push("watch limit " + elapsed(args.timeoutSeconds * 1000));
          else if (valid(v.deadlineAt) && valid(v.startedAt) && v.deadlineAt > v.startedAt)
            fields.push("watch limit " + elapsed(v.deadlineAt - v.startedAt));
        }
        if (key === "read") fields.push(...readStats(v, args, at));
        return show("watch", name, fields);
      }
      const active = status === "starting" || status === "running" || status === "stopping" || status === "draining";
      const why = reason(v, exit, meta);
      if (status === "cancelled") fields.push("cancelled");
      else if (why) fields.push(why);
      else if (status && status !== "running") fields.push(oneLine(status));
      if (v.error) {
        const error = oneLine(v.error);
        fields.push(error.startsWith("Activation not confirmed") ? "/jobs retry" :
          /^(E[A-Z0-9_]{1,24}|delivery failed|spawn failed)$/.test(error) ? error : "error");
      }
      if (v.outputIncomplete || exit?.outputIncomplete) fields.push("incomplete");
      if (v.outputFileError || v.evidenceFileError || exit?.outputFileError) fields.push("file error");
      fields.push(...readStats(v, args, active ? at : undefined));
      if (active && valid(args.waitSeconds)) fields.push("wait elapsed");
      if (deadline && (status === "starting" || status === "running")) fields.push("job " + deadline);
      if (watch && why && (status === "ready" || status === "submitted")) fields.push(status === "ready" ? "wake pending" : "submitted");
      if (!watch && meta.wake === "waiting") {
        const left = remaining(meta.watchDeadline, at);
        fields.push(left ? "watch " + left : "wake on exit");
      }
      if (v.truncated || exit?.truncated) fields.push("truncated");
      if (status === "cancelled") return show("cancelled", name, fields);
      if (why || v.error) return show(outcome(v, exit ?? null), name, fields);
      return show(active ? "running" : "unknown", name, fields);
    },
  };
}

module.exports = { bytes, display, linkedExit, noticeSummary, renderers, shortId };
