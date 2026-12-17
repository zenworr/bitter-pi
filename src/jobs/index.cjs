"use strict";
const { setImmediate } = require("node:timers/promises");
const { Type: T, Text, TruncatedText, truncateToWidth } = require("./host.cjs");
const { controller } = require("./controller.cjs");
const { clean } = require("./notices.cjs");
const { capResult } = require("./output.cjs");
const { display, noticeSummary, renderers } = require("./render.cjs");

/** @import { ExtensionAPI, ExtensionContext, ExtensionToolContext, ToolDefinition } from "@earendil-works/pi-coding-agent" */
/** @import { Caller } from "./types.ts" */
/** @import { Static, TProperties, TSchema } from "typebox" */

/** @template {TProperties} P @param {P} properties */
const object = (properties) => T.Object(properties, { additionalProperties: false });
/** @template {TSchema} S @param {S} schema */
const nullable = (schema) => T.Union([schema, T.Null()]);
const str = T.String({ minLength: 1 }), opt = T.Optional;
const label = opt(T.String({ description: "Plain-text label for display." }));
const namespace = { name: "job", description: "Session-local background jobs." };
const options = {
  label,
  wakeOnExit: opt(T.Boolean({ description: "Send the exit status and an output tail after current tools finish. Can start a new turn if idle. Default: false." })),
  timeoutSeconds: opt(T.Integer({ minimum: 1, description: "Stops the job after this many seconds. No time limit by default." })),
};
const scriptDescription = "Runs one background job and returns its ID immediately. Supply either command (Bash, no stdin or TTY) or code (a self-contained Code Mode function body with its own store and tools.sleep({ seconds })). Script output is available at completion.";
const bash = object({ command: str, ...options });
const inputs = {
  run: object({ command: opt(str), code: opt(str), ...options }),
  watch: object({ id: str, enabled: T.Boolean() }),
  list: object({
    includeFinished: opt(T.Boolean({ description: "If true, also lists up to 128 retained finished jobs." })),
    after: opt(T.String({ minLength: 1, description: "Pass the `next` value from the previous result to fetch the next page." })),
  }),
  read: object({
    id: str,
    view: opt(T.Literal("status", { description: "Returns status and metadata without the output." })),
    cursor: opt(T.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER,
      description: "Byte offset into the job’s output. Pass the cursor returned by a previous read to receive only subsequent output. Cannot be combined with view." })),
    waitSeconds: opt(T.Integer({ minimum: 1, description: "Waits up to this many seconds for the job to finish before reading. The job keeps running if the wait expires. Defaults to no wait." })),
  }),
  cancel: object({ id: str }),
};
const wake = T.Union([T.Literal("off"), T.Literal("enabled"), T.Literal("pending"), T.Literal("sent")]);
const meta = {
  id: str, state: str, wake, startedAt: T.Number(), endedAt: opt(T.Number()), label: opt(T.String()), deliveryError: opt(str),
};
const outputs = {
  run: object({ id: str }),
  watch: object({ id: str, changed: T.Boolean(), wake }),
  cancel: object({ id: str, changed: T.Boolean(), state: str }),
  list: object({ items: T.Array(object(meta)), warning: opt(str), omitted: opt(T.Integer()), next: opt(str) }),
  read: object({
    ...meta, bytes: T.Number(), output: opt(T.String()), cursor: opt(T.Integer()), truncated: opt(T.Boolean()),
    outputFile: opt(str), outputFileError: opt(str), outputIncomplete: opt(T.Boolean()),
    exitCode: nullable(T.Integer()), signal: nullable(str), durationMs: opt(T.Number()), error: opt(str), reason: opt(str),
  }),
};
/** @typedef {keyof typeof inputs} Key */
/** @template {Key} K @typedef {Static<(typeof inputs)[K]>} Params */
/** @template {Key} K @typedef {Static<(typeof outputs)[K]>} Result */

/** @param {ReturnType<typeof controller>} c @param {Caller} [caller] @param {boolean} [program] */
function definitions(c, caller, program = false) {
  /** @type {ToolDefinition[]} */ const tools = [];
  /**
   * @template {Key} K
   * @param {K} key
   * @param {string} title
   * @param {string} description
   * @param {(p: Params<K>, ctx: ExtensionToolContext, signal?: AbortSignal, caller?: Caller) => Result<K> | Promise<Result<K>>} fn
   * @param {Pick<ToolDefinition, "annotations">} [extras]
   */
  function register(key, title, description, fn, extras) {
    /** @type {ToolDefinition<(typeof inputs)[K]>} */
    const tool = {
      name: `job_${key}`, namespace, label: title, description,
      parameters: inputs[key], outputSchema: outputs[key], ...extras,
      ...renderers(key, c.card),
      async execute(_, p, signal, _update, ctx) {
        signal?.throwIfAborted();
        if (Object.keys(p).some(k => !Object.hasOwn(inputs[key].properties, k))) throw Error("invalid: unsupported parameter");
        if ("label" in p && p.label && clean(p.label) !== p.label)
          throw Error("invalid: plain text label required");
        const owner = caller?.line;
        // Yield so tight Code Mode polling loops can't starve process exits, output or timers.
        if (key === "read" || key === "list") await setImmediate();
        if (caller) c.authorize(caller, owner, 'id' in p ? p.id : undefined);
        const value = capResult(await fn(p, ctx, signal, caller));
        return { content: [{ type: "text", text: JSON.stringify(value) }], details: {}, structuredContent: value };
      },
    };
    tools.push(tool);
  }
  register("run", "Run a background job",
    "Runs a Bash command in the background in this session’s working directory, without stdin or a TTY. Returns a job ID immediately.", c.start);
  const run = tools[0];
  if (program) run.description = scriptDescription;
  else run.parameters = bash;
  register("watch", "Set exit notification",
    "Enables or disables a job’s exit notification without stopping the job. Enabling it for a finished job queues the notification immediately. Delivery waits for current tools to finish and can start a new turn if the session is idle. A sent notification cannot be repeated.", c.watch);
  register("list", "List jobs",
    "Lists jobs on this session branch. By default, finished jobs appear only if their exit notification is pending. Changing branches, reloading or closing the session clears jobs and their output files.",
    (p, _ctx, _signal, scope) => c.list(p, scope?.line), { annotations: { readOnlyHint: true } });
  register("read", "Read job output",
    "Returns status and output. Long output is limited to the tail, even with a cursor. outputFile points to the captured log when available. Reading does not suppress the exit notification.",
    c.readTool, { annotations: { readOnlyHint: true } });
  register("cancel", "Stop a job",
    "Stops a running job and its descendants and cancels unsent exit notifications. For a finished job, only its notification is affected.", c.cancel);
  return tools;
}

/** @param {ExtensionAPI} pi @param {ReturnType<typeof controller>} c @param {Caller} [caller] */
function install(pi, c, caller) {
  // Pi caches argument validators by schema identity. Replace the definition,
  // never edit the schema in place. A loadout change may occur between turns.
  let enabled = false, active = false, bound = false;
  const tools = definitions(c, caller);
  /** @type {NonNullable<ToolDefinition['prepareLoadout']>} */
  const loadout = ({ declared }) => {
    active = declared.some(t => t.name === 'codemode');
    if (bound && enabled !== active) queueMicrotask(refresh);
    return undefined;
  };
  function refresh() {
    if (!bound || active === enabled) return;
    let names;
    try { names = pi.getActiveTools(); }
    catch { return; } // The host can dispose the runner before this microtask.
    if (!names.includes('job_run')) return;
    enabled = names.includes('codemode');
    const run = tools[0];
    pi.registerTool(enabled ? { ...run, description: scriptDescription, parameters: inputs.run } : run);
    // Registration reapplies Pi's SDK allowlist, including tools disabled since launch.
    if (pi.getActiveTools().some(name => !names.includes(name))) pi.setActiveTools(names);
  }
  if (typeof pi.getActiveTools === "function") {
    pi.on('session_start', () => { bound = true; refresh(); });
    pi.on('session_shutdown', () => { bound = false; });
  }
  tools[0].prepareLoadout = loadout;
  for (const tool of tools) pi.registerTool(tool);
}

/** @param {ExtensionAPI} pi */
function background(pi) {
  const c = controller(pi, (content, ctx, durationMs) => {
    const text = noticeSummary(content, ctx.ui.theme, durationMs);
    ctx.ui.notify(truncateToWidth(text, Math.max(1, (process.stdout.columns || 80) - 2)));
  }, caller => definitions(c, caller, true));
  install(pi, c);
  pi.events.on('bitter-pi:jobs:bind', data => c.bind(data, (api, scope) => install(api, c, scope)));

  pi.registerMessageRenderer?.("bitter-pi:job-exit", (message, options, theme) => {
    const content = String(message.content);
    if (options.expanded) return new Text(theme.fg("text", display(content)), 0, 0);
    const details = /** @type {{ durationMs?: number } | undefined} */ (message.details);
    return new TruncatedText(noticeSummary(content, theme, details?.durationMs));
  });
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
    const rows = items.map((x) => `${x.state} ${x.label ? clean(x.label) + " " : ""}${x.id}`);
    return [warning, rows.length ? rows.join("\n") : "No activity on this branch"].filter(Boolean).join("\n");
  }
  pi.registerCommand("jobs", {
    description: "Inspect jobs or retry undelivered results",
    getArgumentCompletions(prefix) {
      return prefix !== "retry" && "retry".startsWith(prefix)
        ? [{ value: "retry", label: "retry", description: "Retry undelivered results" }] : null;
    },
    async handler(args, ctx) {
      const action = args.trim();
      if (action === "retry") return retry(ctx);
      if (action) {
        const usage = "Use /jobs or /jobs retry";
        if (ctx.mode === "print") process.stderr.write(usage + "\n");
        else ctx.ui.notify(usage, "info");
      } else if (ctx.mode === "tui") await require("./inspect.cjs").inspect(ctx, c, pi.events);
      else if (ctx.mode === "print") process.stdout.write(summary() + "\n");
      else ctx.ui.notify(summary(), "info");
    },
  });
}

module.exports = background;
