"use strict";
const { setImmediate } = require("node:timers/promises");
const { Type: T, Text, TruncatedText, stripTerminalSequences } = require("./host.cjs");
const { controller } = require("./controller.cjs");
const { clean } = require("./notices.cjs");
const { capResult } = require("./output.cjs");
const { inspect } = require("./inspect.cjs");

/** @import { ExtensionAPI, ExtensionContext, ExtensionToolContext, ToolDefinition } from "@earendil-works/pi-coding-agent" */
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

/** @param {string} row */
function noticeSummary(row) {
  try {
    /** @type {Result<"read">} */
    const v = JSON.parse(row);
    const code = v.source === "job" && v.outcome === "exit" && v.evidence ? JSON.parse(v.evidence).exitCode : undefined;
    return [v.label || v.source || "Background", v.outcome, code].filter(x => x != null).join(" ");
  } catch {
    return "Background · result";
  }
}

/** @param {ExtensionAPI} pi */
function background(pi) {
  const c = controller(pi);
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
        const v = result.structuredContent;
        let summary = "";
        if (!options.expanded && v && typeof v === "object") {
          if ("items" in v && Array.isArray(v.items)) summary = `${v.items.length} activities`;
          else if ("id" in v && v.id) summary = `${v.id} · ${v.reason ?? v.outcome ?? v.state ?? "registered"}`;
        }
        component.setText(summary ? theme.fg("muted", display(summary))
          : display(result.content?.find((b) => b.type === "text")?.text ?? ""));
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
    // The first line is provenance.
    if (options.expanded) return new Text(theme.fg("text", display(content)), 0, 0);
    const rows = content.split("\n").slice(1);
    const text = rows.length === 1 ? noticeSummary(rows[0]) : rows.length + " background results";
    return new TruncatedText(theme.fg("muted", display(text)));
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
