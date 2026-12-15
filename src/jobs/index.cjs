"use strict";
const { setImmediate } = require("node:timers/promises");
const { Type: T, Text, TruncatedText, stripTerminalSequences, truncateToWidth } = require("./host.cjs");
const { controller } = require("./controller.cjs");
const { clean } = require("./notices.cjs");
const { capResult, DEFAULT_MAX_BYTES } = require("./output.cjs");
const { inspect } = require("./inspect.cjs");

/** @import { ExtensionAPI, ExtensionContext, ExtensionToolContext, Theme, ToolDefinition } from "@earendil-works/pi-coding-agent" */
/** @import { Static, TProperties, TSchema, TUnknown } from "typebox" */

/** @template {TProperties} P @param {P} properties */
const object = (properties) => T.Object(properties, { additionalProperties: false });
/** @template {TSchema} S @param {S} schema */
const nullable = (schema) => T.Union([schema, T.Null()]);
/** @type {Record<string, TUnknown>} */
const argFields = {};
const str = T.String({ minLength: 1 }), opt = T.Optional, label = opt(T.String());
const sec = opt(T.Integer({ minimum: 1 })), kind = T.Union([T.Literal("job"), T.Literal("watch")]);
const namespace = { name: "background", description: "Session-local jobs and one-shot result watches." };
const wake = "Wakes steer after current tools finish or start a turn if idle.";
const inputs = {
  run: object({ command: str, label, wakeOnExit: opt(T.Boolean()), timeoutSeconds: sec }),
  watch: object({
    jobId: opt(T.String({ minLength: 1, description: "Reuses an existing exit watch and its deadline." })),
    tool: opt(T.String({ minLength: 1, description: "Bare tool name, without a namespace. Each poll runs it." })),
    args: opt(T.Object(argFields, { additionalProperties: true })),
    filter: opt(T.String({ minLength: 1, description: "jq receives successful structured results or text strings (fromjson for JSON text). Errors wake directly." })),
    label,
    intervalSeconds: sec,
    timeoutSeconds: opt(T.Integer({ minimum: 1, description: "Watch deadline from registration; does not stop the job." })),
  }),
  list: object({ kind: opt(kind), includeFinished: opt(T.Boolean()), after: opt(str) }),
  read: object({
    id: str,
    cursor: opt(T.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER })),
    waitSeconds: opt(T.Integer({ minimum: 1, description: "Jobs only. Wait for exit up to this many seconds, then return current state." })),
  }),
  cancel: object({ id: str }),
};
const meta = {
  id: str, kind, state: str, startedAt: T.Number(), linkedJobId: opt(str),
  endedAt: opt(T.Number()), noticeState: opt(str), outcome: opt(str), label,
};
const outputs = {
  run: object({ id: str, watchId: opt(str) }),
  watch: object({ id: str }),
  cancel: object({ id: str, kind, changed: T.Boolean(), state: str }),
  list: object({ items: T.Array(object(meta)), warning: opt(str), omitted: opt(T.Integer()), next: opt(str) }),
  read: T.Object({
    ...meta,
    watchId: opt(str), intervalSeconds: opt(T.Number()), deadlineAt: opt(T.Number()),
    output: opt(T.String()), cursor: opt(T.Integer()), truncated: opt(T.Boolean()),
    outputFile: opt(str), outputFileError: opt(str), evidenceFile: opt(str), evidenceFileError: opt(str),
    outputIncomplete: opt(T.Boolean()), exitCode: opt(nullable(T.Integer())), signal: opt(nullable(str)),
    durationMs: opt(T.Number()), error: opt(str), reason: opt(str), source: opt(str), evidence: opt(T.String()),
  }),
};
/** @typedef {keyof typeof inputs} Key */
/** @template {Key} K @typedef {Static<(typeof inputs)[K]>} Params */
/** @template {Key} K @typedef {Static<(typeof outputs)[K]>} Result */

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

/** @param {string} content @param {Theme} theme */
function noticeSummary(content, theme) {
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
  const total = parts.length > 1 ? ` · ${rows.length}` : "";
  return parts.join("  ") + (rows.length > 1 ? theme.fg("muted", total + " background results") : "");
}

/** @param {ExtensionAPI} pi */
function background(pi) {
  const c = controller(pi, (content, ctx) => {
    const text = noticeSummary(content, ctx.ui.theme);
    ctx.ui.notify(truncateToWidth(text, Math.max(1, (process.stdout.columns || 80) - 2)));
  });
  /**
   * @template {Key} K
   * @param {K} key
   * @param {string} title
   * @param {string} description
   * @param {(p: Params<K>, ctx: ExtensionToolContext, signal?: AbortSignal) => Result<K> | Promise<Result<K>>} fn
   * @param {Pick<ToolDefinition, "annotations" | "reachesTools" | "promptGuidelines">} [extras]
   */
  function register(key, title, description, fn, extras) {
    pi.registerTool({
      name: `background_${key}`, namespace, label: title, promptSnippet: title, description,
      parameters: inputs[key], outputSchema: outputs[key], ...extras,
      renderResult(result, options, theme, context) {
        const component = context.lastComponent instanceof Text ? context.lastComponent : new Text("", 0, 0);
        const text = result.content?.find(b => b.type === "text")?.text ?? "";
        const compact = !options.expanded && !options.isPartial && !context.isError;
        let v = compact ? result.structuredContent : undefined;
        // Pi's ToolExecutionComponent forwards only content and details.
        if (compact && v == null && result.content?.length === 1 && text &&
            text.length <= DEFAULT_MAX_BYTES && Buffer.byteLength(text) <= DEFAULT_MAX_BYTES) {
          try { v = JSON.parse(text); } catch { /* Show the original text below. */ }
        }
        let summary = "";
        if (v && typeof v === "object") {
          if (key === "list" && "items" in v && Array.isArray(v.items)) summary = v.items.length === 1 ? "1 activity" : `${v.items.length} activities`;
          else if ("id" in v && typeof v.id === "string" && v.id) {
            const label = truncateToWidth(oneLine(v.label) || oneLine(v.id), 80);
            if (key === "read" && (v.reason || v.outcome || v.error)) {
              const [color, icon] = marks[outcome(v)];
              component.setText(theme.fg(color, icon) + " " + theme.fg("muted", display(label)));
              return component;
            }
            const state = key === "run" || key === "watch" ? "registered" : oneLine(v.state);
            if (state) summary = state + " · " + label;
          }
        }
        component.setText(summary ? theme.fg("muted", display(summary)) : display(text));
        return component;
      },
      async execute(_, p, signal, _update, ctx) {
        signal?.throwIfAborted();
        if ("label" in p && p.label && clean(p.label) !== p.label)
          throw Error("invalid: plain text label required");
        // Yield so tight Code Mode polling loops can't starve process exits, output or timers.
        if (key === "read" || key === "list") await setImmediate();
        const value = capResult(await fn(p, ctx, signal));
        return { content: [{ type: "text", text: JSON.stringify(value) }], details: {}, structuredContent: value };
      },
    });
  }
  register("run", "Run Bash with an optional exit wake",
    `Runs Bash in the session directory without stdin or a terminal. Returns a job ID; wakeOnExit adds an exit watch. ${wake}`,
    c.start);
  register("watch", "Wake once on job exit or a tool result",
    `Watch jobId for exit or poll tool + args now and every intervalSeconds (default 60). Wake once on change to the whole first result (including timings), or on the first non-null jq output, even false or zero. ${wake}`,
    c.watch, {
      reachesTools: (p) => typeof p.tool === "string" ? [p.tool] : [],
      promptGuidelines: ["Open-ended monitoring with background_watch requires a user request."],
    });
  register("list", "List background jobs and watches",
    "Lists this branch’s jobs and watches (active by default). The next cursor goes in after. Navigation or reload clears activities and files.",
    c.list, { annotations: { readOnlyHint: true } });
  register("read", "Read job output or watch evidence",
    "Job output tail or watch evidence preview. A previous byte cursor selects new output. Large results include a path. Reading does not cancel a wake.",
    c.read, { annotations: { readOnlyHint: true } });
  register("cancel", "Stop a job or cancel an unsent wake",
    "A watch ID stops waiting, not the job. A job ID stops its process group and suppresses its unsent exit wake.",
    c.cancel);

  pi.registerMessageRenderer?.("pi-background:notice:v1", (message, options, theme) => {
    const content = String(message.content);
    if (options.expanded) return new Text(theme.fg("text", display(content)), 0, 0);
    return new TruncatedText(noticeSummary(content, theme));
  });
  const actions = [
    { value: "status", label: "Status — inspect jobs and watches" },
    { value: "retry", label: "Retry — deliver unconfirmed results" },
  ];
  /** @param {ExtensionContext} ctx */
  function retry(ctx) {
    const n = c.retry();
    const text = n ? `Retrying delivery of ${n} background result${n === 1 ? "" : "s"}`
      : "No background results are waiting for delivery";
    if (ctx.mode === "print") process.stdout.write(text + "\n");
    else ctx.ui.notify(text, "info");
  }
  function summary() {
    const { items, warning } = c.list({ includeFinished: false });
    const rows = items.map((x) => `${x.kind} ${x.state} ${x.label ? clean(x.label) + " " : ""}${x.id}`);
    return [warning, rows.length ? rows.join("\n") : "No activity on this branch"].filter(Boolean).join("\n");
  }
  pi.registerCommand("background", {
    description: "Background status and delivery retry",
    getArgumentCompletions(prefix) {
      // A completion on a fully typed command would consume Enter instead of running it.
      if (/\s/.test(prefix)) return null;
      const matches = actions.filter((a) => a.value.startsWith(prefix) && a.value !== prefix);
      return matches.length ? matches.map(({ value, label }) => ({
        value, label: value, description: label.split(" — ")[1],
      })) : null;
    },
    async handler(args, ctx) {
      let [action, ...rest] = args.trim().split(/\s+/);
      if (!action && ctx.mode === "tui") {
        const choice = await ctx.ui.select("Background", actions.map((a) => a.label));
        if (!choice) return;
        action = actions.find((a) => a.label === choice)?.value ?? "";
      }
      if (action === "retry" && !rest.length) return retry(ctx);
      if (action !== "status" || rest.length) {
        const usage = "Use /background status or /background retry";
        if (ctx.mode === "print") process.stderr.write(usage + "\n");
        else ctx.ui.notify(usage, "info");
      } else if (ctx.mode === "tui") await inspect(ctx, c, pi.events);
      else if (ctx.mode === "print") process.stdout.write(summary() + "\n");
      else ctx.ui.notify(summary(), "info");
    },
  });
}

module.exports = background;
