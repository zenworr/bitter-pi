"use strict";
const { setImmediate } = require("node:timers/promises");
const { Type: T, Text, TruncatedText, truncateToWidth } = require("./host.cjs");
const { controller } = require("./controller.cjs");
const { clean } = require("./notices.cjs");
const { capResult } = require("./output.cjs");
const { display, noticeSummary, renderers } = require("./render.cjs");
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
const inputs = {
  run: object({
    command: str, label,
    wakeOnExit: opt(T.Boolean({ description: "Notify when the command finishes. Default false." })),
    timeoutSeconds: sec,
  }),
  watch: object({
    jobId: opt(T.String({ minLength: 1, description: "Reuses any exit watch and deadline." })),
    tool: opt(T.String({ minLength: 1, description: "Bare tool name, called each poll." })),
    args: opt(T.Object(argFields, { additionalProperties: true })),
    filter: opt(T.String({ minLength: 1, description: "jq on each result (fromjson for JSON text). The first non-null output triggers notification, even false or zero. Errors notify directly." })),
    label,
    intervalSeconds: sec,
    timeoutSeconds: opt(T.Integer({ minimum: 1, description: "From registration; stops only the watch." })),
  }),
  list: object({
    kind: opt(kind), includeFinished: opt(T.Boolean()),
    after: opt(T.String({ minLength: 1, description: "Pagination cursor returned as next by the previous call." })),
  }),
  read: object({
    id: str,
    view: opt(T.Union([T.Literal("status"), T.Literal("new")], {
      description: '"status": metadata only. "new": job output since the previous "new" read, shared by all readers.',
    })),
    cursor: opt(T.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER,
      description: "Independent byte offset for job output. Mutually exclusive with view." })),
    waitSeconds: opt(T.Integer({ minimum: 1,
      description: "Wait up to this many seconds for the job to finish before reading. Default: return immediately." })),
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
    bytes: opt(T.Integer()), output: opt(T.String()), cursor: opt(T.Integer()), truncated: opt(T.Boolean()),
    outputFile: opt(str), outputFileError: opt(str), evidenceFile: opt(str), evidenceFileError: opt(str),
    outputIncomplete: opt(T.Boolean()), exitCode: opt(nullable(T.Integer())), signal: opt(nullable(str)),
    durationMs: opt(T.Number()), error: opt(str), reason: opt(str), source: opt(str), evidence: opt(T.String()),
  }),
};
/** @typedef {keyof typeof inputs} Key */
/** @template {Key} K @typedef {Static<(typeof inputs)[K]>} Params */
/** @template {Key} K @typedef {Static<(typeof outputs)[K]>} Result */

/** @param {ExtensionAPI} pi */
function background(pi) {
  const c = controller(pi, (content, ctx, durationMs) => {
    const text = noticeSummary(content, ctx.ui.theme, durationMs);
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
      name: `background_${key}`, namespace, label: title, description,
      parameters: inputs[key], outputSchema: outputs[key], ...extras,
      ...renderers(key, c.label),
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
    "Run a Bash command asynchronously in the session working directory without stdin or a TTY. Returns a job ID. Set wakeOnExit for an exit notification.",
    c.start);
  register("watch", "Wake once on job exit or a tool result",
    "Notify once on job exit (jobId) or a change in a polled result (tool and args). Poll immediately, then every 60 seconds by default. Without a filter, compare the entire result to the first sample, including timings. Notifications arrive after current tools finish or start a turn if idle.",
    c.watch, {
      reachesTools: (p) => typeof p.tool === "string" ? [p.tool] : [],
      promptGuidelines: ["Open-ended monitoring with background_watch requires a user request."],
    });
  register("list", "List background jobs and watches",
    "List jobs and watches on the current session branch. Active items only by default. Navigation or reload clears jobs, watches and their files.",
    c.list, { annotations: { readOnlyHint: true } });
  register("read", "Read job output or watch evidence",
    "Read a job's latest output or a watch's evidence. Returns the output tail by default. Reading does not suppress notifications.",
    c.read);
  register("cancel", "Stop a job or cancel an unsent wake",
    "Watch ID: stop waiting only. Job ID: stop process group and suppress unsent exit wake.",
    c.cancel);

  pi.registerMessageRenderer?.("pi-background:notice:v1", (message, options, theme) => {
    const content = String(message.content);
    if (options.expanded) return new Text(theme.fg("text", display(content)), 0, 0);
    const details = /** @type {{ durationMs?: number } | undefined} */ (message.details);
    return new TruncatedText(noticeSummary(content, theme, details?.durationMs));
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
