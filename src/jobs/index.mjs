import { Type as T } from "typebox";
import { Text, stripTerminalSequences } from "@earendil-works/pi-tui";
import { controller } from "./controller.mjs";
import { clean } from "./notices.mjs";
import { capResult } from "./output.mjs";
const str = T.String({ minLength: 1 }),
  opt = T.Optional,
  sec = opt(T.Integer({ minimum: 1 })),
  label = opt(T.String());
const object = (p) => T.Object(p, { additionalProperties: false }),
  kind = T.Union([T.Literal("job"), T.Literal("watch")]);
const namespace = {
  name: "background",
  description: "Session-local jobs and one-shot result watches.",
};
const meta = {
  id: str,
  kind,
  state: str,
  startedAt: T.Number(),
  linkedJobId: opt(str),
  endedAt: opt(T.Number()),
  noticeState: opt(str),
  outcome: opt(str),
  label,
};
const nullable = (s) => T.Union([s, T.Null()]);
const outputs = {
  background_run: object({ id: str, watchId: opt(str) }),
  background_watch: object({ id: str }),
  background_cancel: object({
    id: str,
    kind,
    changed: T.Boolean(),
    state: str,
  }),
  background_list: object({
    items: T.Array(object(meta)),
    warning: opt(str),
    omitted: opt(T.Integer()),
    next: opt(str),
  }),
  background_read: T.Object({
    ...meta,
    watchId: opt(str),
    intervalSeconds: opt(T.Number()),
    deadlineAt: opt(T.Number()),
    output: opt(T.String()),
    cursor: opt(T.Integer()),
    truncated: opt(T.Boolean()),
    outputFile: opt(str),
    outputFileError: opt(str),
    evidenceFile: opt(str),
    evidenceFileError: opt(str),
    outputIncomplete: opt(T.Boolean()),
    exitCode: opt(nullable(T.Integer())),
    signal: opt(nullable(str)),
    durationMs: opt(T.Number()),
    error: opt(str),
    reason: opt(str),
    source: opt(str),
    evidence: opt(T.String()),
  }),
};
function display(text) {
  return clean(stripTerminalSequences(text));
}
export default function background(pi) {
  const c = controller(pi);
  function register(
    name,
    title,
    snippet,
    description,
    parameters,
    fn,
    extras = {},
  ) {
    pi.registerTool({
      name,
      namespace,
      label: title,
      description,
      promptSnippet: snippet,
      outputSchema: outputs[name],
      renderResult(result, options, theme, context) {
        const component = context.lastComponent ?? new Text("", 0, 0),
          v = result.structuredContent;
        const summary = v?.items
          ? `${v.items.length} activities`
          : v?.id
            ? `${v.id} · ${v.reason ?? v.outcome ?? v.state ?? "registered"}`
            : undefined;
        const raw = result.content?.find((b) => b.type === "text")?.text ?? "";
        component.setText(
          options.expanded || !summary
            ? display(raw)
            : theme.fg("muted", display(summary)),
        );
        return component;
      },
      parameters,
      ...extras,
      async execute(_, p, signal, _update, ctx) {
        signal?.throwIfAborted();
        if (p.label && clean(p.label) !== p.label)
          throw Error("invalid: plain text label required");
        // Reads answer from memory. Yield to the event loop first so a Code Mode script that polls in a
        // loop lets process exits, output and timers advance instead of starving the whole session.
        if (name === "background_read" || name === "background_list")
          await new Promise((r) => setImmediate(r));
        const value = capResult(await fn(p, ctx, signal));
        return {
          content: [{ type: "text", text: JSON.stringify(value) }],
          details: {},
          structuredContent: value,
        };
      },
    });
  }
  register(
    "background_run",
    "Start a background Bash job",
    "Run Bash in the background, optionally waking on exit",
    "Start Bash in the session directory without stdin or a terminal. Returns a job ID; wakeOnExit also schedules a wake.",
    object({
      command: str,
      label,
      wakeOnExit: opt(T.Boolean()),
      timeoutSeconds: sec,
    }),
    c.start,
  );
  register(
    "background_watch",
    "Watch a job or tool result",
    "Wake once on job exit or a tool result",
    "Choose jobId for exit only, or tool + args for polling (now, then every intervalSeconds; default 60). Wake once on change from the first sample, or with a jq filter on the first non-null output, including false or zero.",
    object({
      jobId: opt(str),
      tool: opt(T.String({ minLength: 1, description: "Bare tool name, without a namespace. Each poll runs it." })),
      args: opt(T.Object({}, { additionalProperties: true })),
      filter: opt(T.String({ minLength: 1, description: "Polling only. jq receives the structured result, or a string for text tools." })),
      label,
      intervalSeconds: sec,
      timeoutSeconds: opt(
        T.Integer({
          minimum: 1,
          description:
            "Watch deadline from registration; does not stop the job.",
        }),
      ),
    }),
    c.watch,
    {
      reachesTools: (p) => typeof p.tool === "string" ? [p.tool] : [],
      promptGuidelines: [
        "Open-ended monitoring with background_watch requires a user request.",
      ],
    },
  );
  register(
    "background_list",
    "List background activities",
    "List this branch’s jobs and watches",
    "List this branch’s jobs and watches (active by default). Pass next as after. Navigation or reload clears activities and files.",
    object({ kind: opt(kind), includeFinished: opt(T.Boolean()), after: opt(str) }),
    c.list,
    { annotations: { readOnlyHint: true } },
  );
  register(
    "background_read",
    "Read a background result",
    "Read job output or watch evidence",
    "Job output tail or watch evidence preview. Pass the previous byte cursor for new output. Large results include a path. Reading does not cancel a wake.",
    object({
      id: str,
      cursor: opt(T.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER })),
      waitSeconds: opt(T.Integer({ minimum: 1, description: "Jobs only. Wait for exit up to this many seconds, then return current state." })),
    }),
    c.read,
    { annotations: { readOnlyHint: true } },
  );
  register(
    "background_cancel",
    "Stop a job or cancel an unsent wake",
    "Stop a job or cancel a watch",
    "A watch ID stops waiting, not the job. A job ID stops its process group and suppresses its unsent exit wake.",
    object({ id: str }),
    c.cancel,
  );
  pi.registerMessageRenderer?.(
    "pi-background:notice:v1",
    (message, options, theme) => {
      const rows = String(message.content).split("\n"); // first line is provenance
      const text = options.expanded
        ? String(message.content)
        : rows
            .slice(1)
            .map((row) => {
              try {
                const v = JSON.parse(row);
                return `Background · ${v.id} · ${v.outcome}`;
              } catch {
                return "Background · result";
              }
            })
            .join("\n");
      return new Text(
        theme.fg(options.expanded ? "text" : "accent", display(text)),
        0,
        0,
      );
    },
  );
  const actions = [
    { value: "status", label: "Status — inspect jobs and watches" },
    { value: "retry", label: "Retry — deliver unconfirmed results" },
  ];
  function retry(ctx) {
    const n = c.retry();
    const text = n
      ? `Retrying delivery of ${n} background result${n === 1 ? "" : "s"}`
      : "No background results are waiting for delivery";
    if (ctx.mode === "print") process.stdout.write(text + "\n");
    else ctx.ui.notify(text, "info");
  }
  // Text summary for modes without the TUI inspector.
  function summary() {
    const { items, warning } = c.list({ includeFinished: false });
    const rows = items.map(
      (x) =>
        `${x.kind} ${x.state} ${x.label ? clean(x.label) + " " : ""}${x.id}`,
    );
    return [
      warning,
      rows.length ? rows.join("\n") : "No activity on this branch",
    ]
      .filter(Boolean)
      .join("\n");
  }
  pi.registerCommand("background", {
    description: "Background status and delivery retry",
    // Offer only unfinished subcommand names. Pi applies a visible completion on Enter instead of running
    // the command, so a fully typed `/background status` must not show one.
    getArgumentCompletions: (prefix) => {
      const matches = actions.filter(
        (a) => a.value.startsWith(prefix) && a.value !== prefix,
      );
      return /\s/.test(prefix) || !matches.length
        ? null
        : matches.map((a) => ({
            value: a.value,
            label: a.value,
            description: a.label.split(" — ")[1],
          }));
    },
    handler: async (args, ctx) => {
      let [action, ...rest] = args.trim().split(/\s+/);
      if (!action && ctx.mode === "tui") {
        const choice = await ctx.ui.select(
          "Background",
          actions.map((a) => a.label),
        );
        if (!choice) return;
        action = actions.find((a) => a.label === choice)?.value;
      }
      if (action === "retry" && !rest.length) return retry(ctx);
      if (action !== "status" || rest.length) {
        const usage =
          "Use /background status or /background retry";
        if (ctx.mode === "print") process.stderr.write(usage + "\n");
        else ctx.ui.notify(usage, "info");
        return;
      }
      if (ctx.mode !== "tui") {
        // Print mode has no notification surface; write the summary where the user sees it.
        if (ctx.mode === "print") process.stdout.write(summary() + "\n");
        else ctx.ui.notify(summary(), "info");
        return;
      }
      const { inspect } = await import("./inspect.mjs");
      await inspect(ctx, c, pi.events);
    },
  });
}
