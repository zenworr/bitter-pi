/**
 * agent-runner.ts — Core execution engine: creates sessions, runs agents, collects results.
 */
import { closeSync, mkdirSync, openSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";
import { createAgentSession, createCodemodeExtension, createMcpExtension, createToolSearchExtension, DefaultResourceLoader, getAgentDir, SessionManager, SettingsManager, } from "@earendil-works/pi-coding-agent";
import { abortable } from "./abortable.js";
import { BUILTIN_TOOL_NAMES, getAgentConfig, getConfig, getMemoryToolNames, getReadOnlyMemoryToolNames, getToolNamesForType } from "./agent-types.js";
import { getCacheRetention, installCacheRetention } from "./cache-retention.js";
import { runInChildSessionContext } from "./child-context.js";
import { buildParentContext, dispatchHistory, extractText, onHistoryDisposal } from "./context.js";
import { deniedToolNames } from "./custom-agents.js";
import { DEFAULT_AGENTS } from "./default-agents.js";
import { detectEnv } from "./env.js";
import { FairTurnQueue } from "./fair-turn-queue.js";
import { historyFiles } from "./history.js";
import { buildMemoryBlock, buildReadOnlyMemoryBlock } from "./memory.js";
import { resolveModel } from "./model-resolver.js";
import { resumeModelError } from "./model-scope.js";
import { createNestedSubagentTools, formatChildCompletions, getMaxSubagentDepth } from "./nested-tools.js";
import { buildAgentPrompt, inheritableParentPrompt } from "./prompts.js";
import { preloadSkills } from "./skill-loader.js";
import { createStructuredCapture, createStructuredOutputTool, structuredRetryPrompt } from "./structured-output.js";
/**
 * Tool names registered by THIS extension. Single source of truth so the
 * registration sites (index.ts) and the subagent exclusion list below can't
 * drift apart. These are our own tools, not pi built-ins, so they can't be
 * derived from pi — but they only need defining once.
 */
export const SUBAGENT_TOOL_NAMES = {
    AGENT: "Agent",
    WORKFLOW: "SubagentWorkflow",
    GET_RESULT: "get_subagent_result",
    STEER: "steer_subagent",
    STOP: "stop_subagent",
    HISTORY: "subagent_history_file",
    PARENT_HISTORY: "parent_history_file",
};
/** Names of tools registered by this extension that subagents must NOT inherit. */
const EXCLUDED_TOOL_NAMES = Object.values(SUBAGENT_TOOL_NAMES);
/**
 * Canonical name of an extension for `extensions: [...]` allowlist matching.
 * Lowercased — extension names match case-insensitively so `extensions: [Mcp]`
 * resolves the same as `[mcp]`. Tool names within `ext:foo/bar` are not affected.
 * Directory extensions (`foo/index.ts`) resolve to the parent directory name;
 * single-file extensions to the basename minus `.ts`/`.js`.
 */
export function extensionCanonicalName(extPath) {
    const base = basename(extPath);
    const name = base === "index.ts" || base === "index.js"
        ? basename(dirname(extPath))
        : base.replace(/\.(ts|js)$/, "");
    return name.toLowerCase();
}
/**
 * The unscoped, lowercased npm short name of the pi package that DECLARES
 * `extPath` as an extension entry — or undefined if the entry doesn't belong to
 * such a package.
 *
 * Climbs from the entry's directory looking for the package that owns it, and
 * stays strictly within that package's tree by stopping at two structural
 * boundaries — no hardcoded depth:
 *   - the FIRST `package.json` found (the package root); the entry's own
 *     manifest always sits at the root, above the entry, below any node_modules.
 *   - a `node_modules` directory: a package never spans one (it's where OTHER
 *     packages live), so reaching it means we've climbed out of the package —
 *     stop before reading a consumer's or parent package's manifest.
 * The name is then taken only when that root's `pi.extensions` manifest declares
 * this entry, either as the file itself or as a directory containing it (pi
 * expands `"./dist"` to `dist/index.js`). That "declares this entry" check is
 * deliberate: our own test fixtures live under this repo, whose root manifest
 * declares `./src/index.ts` as `@tintinweb/pi-subagents`, so a looser rule would
 * misattribute every co-located file to `pi-subagents`.
 */
function extensionPackageName(extPath) {
    // `builtin:<name>` names no file; climbing from it would read the process cwd's manifest.
    if (extPath.startsWith("builtin:"))
        return undefined;
    const entry = resolve(extPath);
    let dir = dirname(extPath);
    for (;;) {
        // Climbing into node_modules means we've left the owning package's tree.
        if (basename(dir) === "node_modules")
            return undefined;
        let pkg;
        try {
            pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf-8"));
        }
        catch {
            const parent = dirname(dir);
            if (parent === dir)
                return undefined; // walked to the filesystem root
            dir = parent;
            continue;
        }
        // First package.json wins — it's the package root; decide here.
        const entries = pkg.pi?.extensions;
        if (typeof pkg.name === "string" &&
            Array.isArray(entries) &&
            entries.some((e) => {
                if (typeof e !== "string")
                    return false;
                // A declaration may name a directory (`"./dist"`) that pi resolves to
                // `dist/index.js`, so an entry belongs to this package when it equals the
                // declaration or lives underneath it. The `${sep}` boundary keeps that
                // prefix test platform-correct (`dist-v2` never matches `"./dist"`).
                const declared = resolve(dir, e);
                return declared === entry || entry.startsWith(`${declared}${sep}`);
            })) {
            const short = pkg.name.startsWith("@") ? pkg.name.slice(pkg.name.indexOf("/") + 1) : pkg.name;
            return short.toLowerCase();
        }
        return undefined;
    }
}
/**
 * All names an extension answers to for allowlist matching (lowercased): its
 * path-derived {@link extensionCanonicalName} plus, when a pi package manifest
 * declares this entry, that package's unscoped short name (`@scope/foo` → `foo`).
 * #143: an extension installed via `pi.extensions: ["./src/index.ts"]` would
 * otherwise only ever match as `src` (the source directory), never by its
 * package name. The path-derived name is preserved, so it keeps matching too.
 */
export function extensionCanonicalNames(extPath) {
    const canonical = extensionCanonicalName(extPath);
    const pkg = extensionPackageName(extPath);
    return pkg && pkg !== canonical ? [canonical, pkg] : [canonical];
}
/**
 * Classify `extensions: string[]` frontmatter entries for the loader-level filter.
 *
 * An entry is a PATH iff it contains a path separator or starts with `~`; otherwise
 * it is a NAME. `"*"` sets the wildcard flag (keep all default-discovered extensions).
 *
 * Path entries are resolved (`~` expanded, made absolute against `cwd`) into `paths`
 * — and their canonical name is also added to `names`. The loader override matches
 * everything by canonical name, so path-loaded extensions are matched via their name
 * rather than their post-staging `Extension.path`.
 */
export function parseExtensionsSpec(entries, cwd) {
    const names = new Set();
    const paths = [];
    let wildcard = false;
    for (const entry of entries) {
        if (!entry)
            continue;
        if (entry === "*") {
            wildcard = true;
            continue;
        }
        const isPathEntry = entry.includes("/") || entry.includes("\\") || entry.startsWith("~");
        if (!isPathEntry) {
            names.add(entry.toLowerCase());
            continue;
        }
        let p = entry;
        if (p === "~" || p.startsWith("~/") || p.startsWith("~\\")) {
            p = homedir() + p.slice(1);
        }
        const abs = isAbsolute(p) ? p : resolve(cwd, p);
        paths.push(abs);
        names.add(extensionCanonicalName(abs));
    }
    return { names, paths, wildcard };
}
/**
 * Parse raw `ext:` selector strings (from the `tools:` CSV) into the set of
 * extension names to keep loaded and a per-extension tool-narrowing map.
 *
 * `ext:foo` → `extNames` has `foo`, no narrowing entry (all of foo's tools).
 * `ext:foo/bar` → `extNames` has `foo`, `narrowing.foo` has `bar` (only `bar`).
 * A name lands in `narrowing` only when a `/tool` form is seen, so a bare
 * `ext:foo` alongside `ext:foo/bar` leaves narrowing in effect (narrowing wins).
 * The split is on the first `/`; extension canonical names never contain `/`.
 */
export function parseExtSelectors(entries) {
    const extNames = new Set();
    const narrowing = new Map();
    for (const raw of entries) {
        if (!raw)
            continue;
        const body = raw.slice("ext:".length);
        const slash = body.indexOf("/");
        // Extension name matches case-insensitively (matches the loader-side canonical
        // name). Tool names are case-preserved — they're matched against pi-mono's
        // registered identifiers, which are case-sensitive.
        const name = (slash === -1 ? body : body.slice(0, slash)).trim().toLowerCase();
        if (!name)
            continue;
        extNames.add(name);
        if (slash === -1)
            continue;
        const tool = body.slice(slash + 1).trim();
        if (!tool)
            continue;
        let set = narrowing.get(name);
        if (!set) {
            set = new Set();
            narrowing.set(name, set);
        }
        set.add(tool);
    }
    return { extNames, narrowing };
}
/** pi's MCP resource tools, which it counts as MCP tools alongside `mcp__<server>__<tool>`. */
const MCP_RESOURCE_TOOL_NAMES = new Set(["list_mcp_resources", "list_mcp_resource_templates", "read_mcp_resource"]);
/** The tools that reach `codemode`/`deferred` MCP tools: neither is declared to the model. */
const MCP_BRIDGE_TOOL_NAMES = new Set(["codemode", "tool_search"]);
const isMcpToolName = (name) => name.startsWith("mcp__") || MCP_RESOURCE_TOOL_NAMES.has(name);
/** Whether `name` matches one of the `tools:` `mcp__` entries: an exact name or a `*` pattern. */
function matchesToolPattern(name, patterns) {
    return patterns.some((p) => p.includes("*")
        ? new RegExp(`^${p.split("*").map((s) => s.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join(".*")}$`).test(name)
        : p === name);
}
/**
 * Keep a subagent's tool scope correct as extensions register tools over time.
 *
 * Extensions may call `registerTool` long after load — pi-mcp from `session_start`,
 * context-mode from `before_agent_start` — so scope has to be re-derived rather than
 * snapshotted. `registerTool` writes into the very `extension.tools` maps this reads,
 * so `inScope()` sees late arrivals on the next call.
 *
 * Two enforcement points, because neither covers the whole picture:
 *
 *   - `turn_end` re-narrows the ACTIVE set. pi emits `turn_end` immediately before
 *     `prepareNextTurn` re-snapshots `agent.state.tools`, and session listeners run
 *     synchronously, so the narrow lands in time for turns 2..N.
 *   - `beforeToolCall` blocks out-of-scope calls. Turn 1 cannot be narrowed at all:
 *     `before_agent_start` fires INSIDE `prompt()` and may widen the tool set, but
 *     `createContextSnapshot()` freezes that turn's tools immediately after — there
 *     is no hook in between. A call-time check is the only correct guard there.
 *
 * Both are installed on the session and deliberately NOT unsubscribed: they must
 * outlive the `runAgent` call so resumed/steered turns stay scoped. pi's `dispose()`
 * clears `_eventListeners`, so they die with the session rather than leaking.
 *
 * Only meaningful when extensions are loaded — under `noExtensions`/`isolated` the
 * static `allowedToolNames` allowlist already gates the registry itself.
 */
export function installExtensionToolScope(session, ctx) {
    const { loader, toolNames, disallowedSet, extNames, narrowing, mcpToolPatterns, readmitToolNames, nestedCallGate } = ctx;
    // The names allowed right now. Mirrors the `ext:` opt-in flip: when any `ext:`
    // selector is present, extension tools become an explicit allowlist — a loaded
    // extension not named by a selector contributes nothing (its handlers still ran),
    // and `ext:foo/bar` narrows `foo` to just `bar`.
    const inScope = () => {
        const keep = new Set(toolNames.filter((t) => !disallowedSet?.has(t)));
        const optInActive = extNames.size > 0;
        // Aliases only serve selector matching, and resolving them reads package
        // manifests from disk — this runs on every tool call.
        const needsAliases = optInActive || narrowing.size > 0;
        for (const extension of loader.getExtensions().extensions) {
            const canons = needsAliases ? extensionCanonicalNames(extension.path) : [];
            if (optInActive && !canons.some((c) => extNames.has(c)))
                continue;
            // First alias that carries a narrowing set — a user won't narrow one
            // extension under two different names, so first-match is correct.
            const narrowed = canons.map((c) => narrowing.get(c)).find(Boolean);
            for (const name of extension.tools.keys()) {
                if (narrowed && !narrowed.has(name))
                    continue;
                if (disallowedSet?.has(name))
                    continue;
                keep.add(name);
            }
        }
        // Bare `mcp__` entries, as in pi's `--tools`: only matching MCP tools stay, from
        // whichever extension serves them (pi's MCP or an adapter), even one the `ext:`
        // opt-in left out — and so do the bridges that reach them.
        if (mcpToolPatterns) {
            for (const name of keep) {
                if (isMcpToolName(name) && !matchesToolPattern(name, mcpToolPatterns))
                    keep.delete(name);
            }
            for (const extension of loader.getExtensions().extensions) {
                for (const name of extension.tools.keys()) {
                    if (disallowedSet?.has(name))
                        continue;
                    if (MCP_BRIDGE_TOOL_NAMES.has(name) || matchesToolPattern(name, mcpToolPatterns))
                        keep.add(name);
                }
            }
        }
        for (const name of EXCLUDED_TOOL_NAMES)
            keep.delete(name);
        // Injected tools are legitimately active for this agent — re-admit them so
        // the renarrow keeps them in the active set and beforeToolCall doesn't
        // block them. Already vetted against `disallowed_tools` by the caller,
        // which is the only place that knows which kind may be taken back.
        for (const name of readmitToolNames)
            keep.add(name);
        return keep;
    };
    // Names this agent selects explicitly: its built-ins, injected tools, `ext:foo/bar`
    // narrowings and exact `mcp__` entries. pi activates a named tool even when it is
    // `defaultActive: false`, as `--tools` does.
    const named = new Set([
        ...toolNames,
        ...readmitToolNames,
        ...[...narrowing.values()].flatMap((s) => [...s]),
        ...(mcpToolPatterns ?? []).filter((p) => !p.includes("*")),
    ]);
    // Activate what pi itself would: only tools declared to the model (`direct`/
    // `model-only` exposure), and of those only named ones or ones not opted out
    // with `defaultActive: false`. `codemode`/`deferred` tools (pi's MCP tools by
    // default) stay undeclared until their extension or `tool_search` activates
    // them — so an already-active tool is kept, or turn_end would undo that.
    const renarrow = () => {
        const allowed = inScope();
        const current = session.getActiveToolNames();
        const active = new Set(current);
        const next = session
            .getAllTools()
            .filter(({ name, exposure = "direct" }) => {
            if (!allowed.has(name))
                return false;
            if (active.has(name))
                return true;
            if (exposure !== "direct" && exposure !== "model-only")
                return false;
            return named.has(name) || session.getToolDefinition(name)?.defaultActive !== false;
        })
            .map((t) => t.name);
        // setActiveToolsByName unconditionally rebuilds the system prompt, so skip
        // the no-op that steady-state turns would otherwise pay for every turn.
        if (next.length !== current.length || next.some((n, i) => n !== current[i])) {
            session.setActiveToolsByName(next);
        }
    };
    // Activate what registered during session_start (eager MCP servers); pi would
    // otherwise leave only its four default built-ins active at turn 1.
    renarrow();
    session.subscribe((event) => {
        if (event.type === "turn_end")
            renarrow();
    });
    nestedCallGate.allows = (name) => inScope().has(name);
    const priorBeforeToolCall = session.agent.beforeToolCall;
    session.agent.beforeToolCall = async (context, signal) => {
        if (!inScope().has(context.toolCall.name)) {
            return {
                block: true,
                reason: `Tool "${context.toolCall.name}" is not available to this subagent.`,
            };
        }
        return priorBeforeToolCall?.(context, signal);
    };
}
const backgrounds = new WeakMap();
const childHistory = new WeakMap();
/**
 * Inline extension that applies the subagent's tool scope to calls a tool makes
 * through `ctx.executeTool()` — codemode scripts calling MCP tools. pi runs those
 * past extensions' `tool_call` handlers only, never `agent.beforeToolCall`, and
 * every registered `codemode`/`deferred` tool is callable there whether or not
 * it is in scope.
 */
const SCOPE_GATE_NAME = "pi-subagents-scope";
// Child loops share Pi's UI thread. Space out simultaneous transitions to tools
// and the next model call, not token deltas or the work itself.
const childCompletions = new FairTurnQueue();
function scopeGateExtension(gate, resetHistory) {
    return {
        name: SCOPE_GATE_NAME,
        hidden: true,
        factory: (ext) => {
            gate.events = ext.events;
            if (resetHistory) {
                ext.on("agent_end", resetHistory);
                ext.on("session_tree", resetHistory);
                ext.on("session_shutdown", resetHistory);
            }
            ext.on("message_end", async ({ message }) => {
                if (message.role === "assistant" || message.role === "toolResult")
                    await childCompletions.wait();
            });
            ext.on("tool_call", (event) => gate.allows?.(event.toolName) === false
                ? { block: true, reason: `Tool "${event.toolName}" is not available to this subagent.` }
                : undefined);
        },
    };
}
/** Default max turns. undefined = unlimited (no turn limit). */
let defaultMaxTurns;
/** Normalize max turns. undefined or 0 = unlimited, otherwise minimum 1. */
export function normalizeMaxTurns(n) {
    if (n == null || n === 0)
        return undefined;
    return Math.max(1, n);
}
/** Get the default max turns value. undefined = unlimited. */
export function getDefaultMaxTurns() { return defaultMaxTurns; }
/** Set the default max turns value. undefined or 0 = unlimited, otherwise minimum 1. */
export function setDefaultMaxTurns(n) { defaultMaxTurns = normalizeMaxTurns(n); }
/**
 * The turn limit a run of `type` will actually enforce: an explicit value if the
 * caller supplied one, else the agent's own `max_turns`, else the project
 * default. `undefined` = unlimited.
 *
 * Exported because the widget's turn counter (`↻3≤20`) has to predict this
 * before the run starts, and a second copy of the expression would drift from
 * the one below that enforces it.
 */
export function resolveEffectiveMaxTurns(type, explicit) {
    return normalizeMaxTurns(explicit ?? getAgentConfig(type)?.maxTurns ?? defaultMaxTurns);
}
/**
 * Project default for `persist_session`, from the `rememberAgents` setting.
 * On by default: a persisted session is what lets `@handle` reopen an agent's
 * conversation after its record has been evicted, which is the whole point of
 * addressing an agent by a name that outlives one run. Per-agent frontmatter
 * still overrides it in both directions.
 */
let rememberAgents = true;
/** Whether subagent sessions are persisted by default. */
export function getRememberAgents() { return rememberAgents; }
/** Set whether subagent sessions are persisted by default. */
export function setRememberAgents(b) { rememberAgents = b; }
/**
 * Where a persisted subagent session is created, from the `sessionLayout`
 * setting. `per-parent` by default: pi reads its sessions folder one level
 * deep, so a child saved in a folder of its own stays out of `--continue`,
 * `/resume` and id lookup, which then show only the user's conversations.
 */
let sessionLayout = "per-parent";
/** Where persisted subagent sessions are created. */
export function getSessionLayout() { return sessionLayout; }
/** Set where persisted subagent sessions are created. */
export function setSessionLayout(layout) { sessionLayout = layout; }
/** Additional turns allowed after the soft limit steer message. */
let graceTurns = 5;
/** Get the grace turns value. */
export function getGraceTurns() { return graceTurns; }
/** Set the grace turns value (minimum 1). */
export function setGraceTurns(n) { graceTurns = Math.max(1, n); }
/** Time between the wrap-up steer at `maxMinutes` and the hard abort. */
const TIME_LIMIT_GRACE_MS = 60_000;
/** The longest delay a Node timer takes. A longer one fires after 1 ms. */
const MAX_TIMER_MS = 2 ** 31 - 1;
/** How long a stopped run may take to unwind before it is given up on. */
export const STOP_SETTLE_TIMEOUT_MS = 5_000;
/**
 * Try to find the right model for an agent type.
 * Priority: explicit option > config.model > parent model.
 */
export function resolveDefaultModel(parentModel, registry, configModel) {
    if (configModel === undefined)
        return parentModel;
    const resolved = Array.isArray(configModel)
        ? resolveModel(configModel[0] ?? "", registry, configModel)
        : resolveModel(configModel, registry);
    if (typeof resolved === "string")
        throw new Error(resolved);
    return resolved;
}
/**
 * Pi can omit an overflow or retry attempt from session.messages BEFORE it
 * knows whether recovery will work. Keep this invocation's message_end
 * outcome until an actual later assistant response supersedes it. The same
 * boundary keeps a resume from returning its predecessor's text (#144).
 */
function collectOutcome(session) {
    let cursor = session.messages.length;
    let observed = false;
    let progress = "";
    let modelStopReason;
    let fallback = false;
    let text = "";
    let failure;
    const pending = new Set();
    function accept(message, streamed = "") {
        if (message.role === "toolResult") {
            if (!observed && !message.toolCallId && pending.size === 1)
                pending.clear();
            else if (!pending.delete(message.toolCallId))
                return;
            if (pending.size === 0)
                failure = undefined;
            return;
        }
        if (message.role !== "assistant")
            return;
        // Only successful turns contribute fallback text. Keep a failed attempt's
        // partial output for the caller, but never promote it to a retry's answer.
        if (!failure && text)
            progress = text;
        const answer = extractText(message.content ?? []).trim() || streamed.trim();
        modelStopReason = message.stopReason;
        fallback = !answer && !!progress;
        text = answer || progress;
        pending.clear();
        failure = undefined;
        if (message.stopReason === "error") {
            failure = message.errorMessage?.trim() || "provider error with no output";
        }
        else if (message.stopReason === "aborted") {
            // Manager stops and hard limits take precedence over a provider abort.
            failure = message.errorMessage?.trim() || "run was aborted";
        }
        else if (message.stopReason === "length") {
            failure = answer ? "run hit the output token limit; answer truncated" : "run hit the output token limit before producing any text";
        }
        else if (message.stopReason === "toolUse") {
            for (const block of message.content)
                if (block.type === "toolCall")
                    pending.add(block.id);
            failure = "run ended after a tool call, before the tool returned a result";
        }
    }
    return {
        observe(event, streamed) {
            if (event.type === "message_end") {
                observed = true;
                accept(event.message, streamed);
            }
            else if (event.type === "agent_settled" && event.aborted) {
                observed = true;
                pending.clear();
                failure ??= "agent run was aborted";
            }
        },
        final() {
            // Sessions without message events: inspect only this prompt's suffix.
            if (!observed) {
                while (cursor < session.messages.length)
                    accept(session.messages[cursor++]);
            }
            return { text, failure, modelStopReason, partial: fallback || modelStopReason === "length" || undefined };
        },
    };
}
/**
 * Keep an agent's run open while background children it started are still
 * running, and hand it each batch of their results as a further turn — the
 * main session's headless drain, one level down. Without it the run ends
 * first, the manager stops the children, and their work is lost while the
 * agent's answer calls them "running".
 *
 * Results the agent already read (`get_subagent_result`, an inline resume)
 * are marked consumed and not sent again; neither are children started before
 * `since` — a resume's earlier, cut-short run owned those, and the agent can
 * still fetch them by id. Ends when nothing is pending, the
 * run is aborted (signal or turn limit), or its last turn failed; the manager's
 * `abortOwnedChildren` then stops whatever is left, as before.
 */
async function drainChildren(session, drain, run, stopped, since, 
/** Prompts the session; false when the run was given up on first. */
prompt) {
    const background = backgrounds.get(session);
    if (!drain && !background)
        return;
    while (!run.aborted && !stopped.aborted && run.outcome().failure === undefined) {
        const wake = background?.poll();
        if (wake && "message" in wake) {
            // No await between checking stop and handing off to Pi. This is a
            // tracked prompt, with the original abort, turn limits and accounting.
            if (!(await prompt(wake.message)))
                return;
            continue;
        }
        const unread = drain?.manager.settledChildren(drain.parentAgentId)
            .filter(r => !r.resultConsumed && r.startedAt >= since) ?? [];
        if (unread.length > 0) {
            for (const r of unread)
                r.resultConsumed = true;
            if (!(await prompt(formatChildCompletions(unread))))
                return;
            continue;
        }
        // No prompt is active while it waits, so pi only queues a steer (the
        // record still says "running", so steering is accepted). Run it as the next
        // turn rather than leave it until a child finishes. Already expanded when
        // it was queued, hence no second expansion.
        if (session.getSteeringMessages().length > 0) {
            if (!(await prompt(session.clearQueue().steering.join("\n\n"), { expandPromptTemplates: false })))
                return;
            continue;
        }
        if (!drain && !wake)
            return;
        // Background's timers are unref'd so an ordinary Pi process can exit.
        // A headless host awaiting this particular run must stay alive instead.
        const keepAlive = wake ? setInterval(() => { }, MAX_TIMER_MS) : undefined;
        let unsubscribe = () => { };
        const steered = new Promise(resolve => {
            unsubscribe = session.subscribe(event => {
                if (event.type === "queue_update" && event.steering.length > 0)
                    resolve();
            });
        });
        try {
            const childPending = drain?.manager.waitForChild(drain.parentAgentId) ?? Promise.resolve(false);
            const waits = [steered.then(() => true)];
            if (wake) {
                const changed = wake.changed.then(() => true);
                waits.push(changed, childPending.then(pending => pending || changed));
            }
            else
                waits.push(childPending);
            if (!(await abortable(Promise.race(waits), stopped)))
                return;
        }
        catch {
            return; // stopped while waiting: the settle path stops the children
        }
        finally {
            clearInterval(keepAlive);
            unsubscribe();
        }
    }
}
/**
 * Observe one prompt of a session — a spawn's or a resume's — and enforce its
 * turn limit: steer once at `maxTurns`, hard-abort after the grace turns.
 * `steered` / `aborted` are live fields, read while the prompt is still in
 * flight (the structured-output retry) and after it settles (the result).
 * Shared by `runAgent` and `resumeAgent` so a resumed run is bounded exactly
 * like the first one (#368).
 */
function observeRun(session, options, stopper) {
    const outcome = collectOutcome(session);
    let turnCount = 0;
    let currentMessageText = "";
    const timers = [];
    const after = (ms, fn) => { timers.push(setTimeout(fn, ms).unref()); };
    const run = {
        outcome() {
            const final = outcome.final();
            return { ...final, text: currentMessageText.trim() || final.text };
        },
        steered: false,
        aborted: false,
        /** The first limit to fire; a later one does not relabel the run. */
        limit: undefined,
        unsubscribe: () => { },
    };
    const hardAbort = (limit) => {
        if (run.aborted)
            return;
        run.aborted = true;
        run.limit ??= limit;
        stopper.stop();
    };
    if (options.maxMinutes != null) {
        after(Math.min(options.maxMinutes * 60_000, MAX_TIMER_MS), () => {
            if (!run.steered) {
                run.steered = true;
                run.limit = "time";
                session.steer("Time limit reached. Finish now.").catch(() => { });
            }
            after(TIME_LIMIT_GRACE_MS, () => hardAbort("time"));
        });
    }
    const unsubscribe = session.subscribe((event) => {
        outcome.observe(event, currentMessageText);
        if (event.type === "turn_end") {
            turnCount++;
            options.onTurnEnd?.(turnCount);
            if (options.maxTurns != null) {
                if (!run.steered && turnCount >= options.maxTurns) {
                    run.steered = true;
                    run.limit = "turns";
                    session.steer("Turn limit reached. Finish now.");
                }
                else if (run.steered && turnCount >= options.maxTurns + graceTurns) {
                    hardAbort("turns");
                }
            }
        }
        if (event.type === "message_start" && event.message.role === "assistant") {
            currentMessageText = "";
        }
        if (event.type === "message_update" && event.assistantMessageEvent.type === "text_delta") {
            currentMessageText += event.assistantMessageEvent.delta;
            options.onTextDelta?.(event.assistantMessageEvent.delta, currentMessageText);
        }
        if (event.type === "tool_execution_start") {
            options.onToolActivity?.({ type: "start", toolName: event.toolName });
        }
        if (event.type === "tool_execution_end") {
            options.onToolActivity?.({ type: "end", toolName: event.toolName });
        }
        if (event.type === "message_end" && event.message.role === "assistant") {
            currentMessageText = "";
            const u = event.message.usage;
            if (u)
                options.onAssistantUsage?.({
                    input: u.input ?? 0,
                    output: u.output ?? 0,
                    cacheWrite: u.cacheWrite ?? 0,
                    cacheRead: u.cacheRead ?? 0,
                    cost: u.cost?.total ?? 0,
                });
        }
        if (event.type === "compaction_end" && !event.aborted && event.result) {
            options.onCompaction?.({ reason: event.reason, tokensBefore: event.result.tokensBefore });
        }
    });
    run.unsubscribe = () => {
        unsubscribe();
        for (const timer of timers)
            clearTimeout(timer);
    };
    return run;
}
/** What `Stopper.within` resolves to when the run was given up on first. */
const GAVE_UP = Symbol("gave-up");
/**
 * The stop half of one run: abort the session, and give up on the run
 * STOP_SETTLE_TIMEOUT_MS later if it has not unwound by then. A tool that
 * ignores its abort signal, or a `session_start` handler that never returns,
 * would otherwise hold the record at "running" forever, with nothing able to
 * stop, resume or wait on it (#318).
 */
function createStopper() {
    let session;
    let timer;
    let giveUp = () => { };
    const gaveUp = new Promise(resolve => { giveUp = () => resolve(GAVE_UP); });
    const stopped = new AbortController();
    return {
        stop() {
            if (stopped.signal.aborted)
                return;
            stopped.abort();
            if (session)
                backgrounds.get(session)?.close();
            void session?.abort();
            timer ??= setTimeout(giveUp, STOP_SETTLE_TIMEOUT_MS).unref();
        },
        stopped: stopped.signal,
        attach(s) {
            session = s;
            if (!stopped.signal.aborted)
                backgrounds.get(s)?.open();
        },
        /** `work`'s value, or GAVE_UP when the run is given up on first. */
        within(work) { return Promise.race([work, gaveUp]); },
        dispose() {
            if (session && !stopped.signal.aborted)
                backgrounds.get(session)?.close();
            clearTimeout(timer);
            if (session)
                return childHistory.get(session)?.reset();
        },
    };
}
const stoppedDuringStartup = () => new Error("stopped before its session finished starting");
/** Resolves when `work` ends, either way. */
const ended = (work) => work.then(() => { }, () => { });
// Pi may still reach provider dispatch with an already-aborted signal when
// stop lands in before_agent_start. Guard only this activation, including
// async context hooks. Do not wrap streamFunction: Pi keys auth by identity.
async function activate(session, message, stopped) {
    const agent = session.agent;
    const transform = agent.transformContext;
    const guarded = async (messages, signal) => {
        stopped.throwIfAborted();
        const result = transform ? await transform(messages, signal) : messages;
        stopped.throwIfAborted();
        signal?.throwIfAborted();
        return result;
    };
    agent.transformContext = guarded;
    try {
        await session.sendCustomMessage(message, { triggerTurn: true });
    }
    finally {
        if (agent.transformContext === guarded)
            agent.transformContext = transform;
    }
}
/**
 * `session.prompt` for one run. False when the run is given up on first; the
 * prompt it gave up on then goes to `onGaveUp`, as a promise of its end.
 */
function prompter(session, stopper, onGaveUp) {
    return async (text, options) => {
        // A task is not a request to execute a child extension command. Pi uses
        // the same switch for commands and skill expansion, so disable it only
        // for a registered command (Pi splits the command name at the first space).
        if (typeof text === "string" && text.startsWith("/") && options?.expandPromptTemplates !== false
            && session.extensionRunner.getCommand(text.slice(1).split(" ", 1)[0])) {
            options = { ...options, expandPromptTemplates: false };
        }
        const prompting = typeof text !== "string"
            ? activate(session, text, stopper.stopped)
            : options ? session.prompt(text, options) : session.prompt(text);
        if (await stopper.within(prompting) !== GAVE_UP)
            return true;
        onGaveUp(ended(prompting));
        return false;
    };
}
/** Stop the run when `signal` aborts. Returns a cleanup function to remove the listener. */
function forwardAbortSignal(stopper, signal) {
    if (!signal)
        return () => { };
    // `addEventListener` never fires for a signal that is already aborted.
    if (signal.aborted)
        stopper.stop();
    const onAbort = () => stopper.stop();
    signal.addEventListener("abort", onAbort, { once: true });
    return () => signal.removeEventListener("abort", onAbort);
}
function resolveConfiguredSessionDir(sessionDir, cwd) {
    if (!sessionDir)
        return undefined;
    if (sessionDir === "~" || sessionDir.startsWith("~/"))
        return resolve(homedir(), sessionDir.slice(2));
    if (isAbsolute(sessionDir))
        return sessionDir;
    return resolve(cwd, sessionDir);
}
/**
 * Open an agent's saved session to continue it — or a copy of it, when the
 * session belongs to another parent.
 *
 * pi's `/fork` and `/clone` copy the parent's entries, saved agent records
 * included, so two parent sessions can each resume the same agent. Appending
 * both continuations to one file would interleave two histories in it. The
 * child's header names the parent that spawned it; a resume from any other
 * parent forks the child alongside, exactly as pi forked the parent, and the
 * copy is that parent's from then on. A header with no parent (a child
 * spawned from a context without a session file) gives nothing to compare,
 * so it opens in place as before.
 */
function reopenSession(file, parentSessionFile, sessionDir) {
    // Pi's open() initializes missing and zero-byte files as new sessions.
    const saved = statSync(file, { throwIfNoEntry: false });
    if (!saved?.isFile() || saved.size === 0)
        throw new Error("Cannot resume: saved child session is missing or empty.");
    const opened = SessionManager.open(file, sessionDir);
    const owner = opened.getHeader()?.parentSession;
    if (owner === undefined || owner === parentSessionFile)
        return opened;
    // forkFrom always names the source child as parent. Let Pi allocate the new
    // header and path, then copy all entries verbatim so branch IDs survive.
    const copy = SessionManager.create(opened.getCwd(), sessionDir, { parentSession: parentSessionFile });
    const path = copy.getSessionFile();
    mkdirSync(dirname(path), { recursive: true });
    const fd = openSync(path, "wx", 0o600);
    try {
        writeFileSync(fd, `${JSON.stringify(copy.getHeader())}\n`);
        for (const entry of opened.getEntries())
            writeFileSync(fd, `${JSON.stringify(entry)}\n`);
    }
    finally {
        closeSync(fd);
    }
    copy.setSessionFile(path);
    return copy;
}
// Pi records virtual selections in model_change, but replies name their physical
// targets. For physical models stop at the latest reply; don't rebuild history.
function recordedModel(manager, virtualPin) {
    let entry = manager.getLeafEntry();
    while (entry) {
        if (entry.type === "model_change")
            return { provider: entry.provider, id: entry.modelId };
        if (!virtualPin && entry.type === "message" && entry.message.role === "assistant" && entry.message.api !== "pi-virtual") {
            return { provider: entry.message.provider, id: entry.message.model };
        }
        entry = entry.parentId ? manager.getEntry(entry.parentId) : undefined;
    }
    return undefined;
}
export async function runAgent(ctx, type, prompt, options) {
    // Armed before any setup, so a stop is bounded from the first await on.
    const stopper = createStopper();
    const cleanupAbort = forwardAbortSignal(stopper, options.signal);
    try {
        return await startAndRunAgent(stopper, ctx, type, prompt, options);
    }
    finally {
        cleanupAbort();
        await stopper.dispose();
    }
}
async function startAndRunAgent(stopper, ctx, type, prompt, options) {
    const config = getConfig(type);
    const agentConfig = getAgentConfig(type);
    // Resolve working directory: worktree override > parent cwd
    const effectiveCwd = options.cwd ?? ctx.cwd;
    // Filesystem work happens in effectiveCwd; config discovery in configCwd.
    // They differ only for SpawnOptions.cwd spawns (config stays with the parent).
    const configCwd = options.configCwd ?? effectiveCwd;
    const inherit = options.inheritContext && !options.resumeSessionFile;
    const parentHistory = inherit ? options.parentHistory ?? dispatchHistory(ctx) : undefined;
    // Capture the same tool policy as the agent definition, before another
    // spawn can reload the definitions while this one is waiting.
    let toolNames = getToolNamesForType(type);
    const env = await stopper.within(detectEnv(options.pi, effectiveCwd));
    if (env === GAVE_UP || stopper.stopped.aborted)
        throw stoppedDuringStartup();
    // All callers already have a record, a pool slot and an abort controller.
    // Yield between competing setups, never for the lifetime of a worker.
    if (options.startTurns) {
        const ready = await options.startTurns.wait(options.signal);
        if (!ready || options.signal?.aborted || options.startTurns.closed)
            throw stoppedDuringStartup();
    }
    // Get parent system prompt for append-mode agents, without the sections the
    // child session renders itself (skills, model, cwd, extension sections).
    const parentSystemPrompt = inheritableParentPrompt(ctx.getSystemPrompt(), ctx.cwd);
    // Build prompt extras (memory, skill preloading)
    const extras = {};
    if (options.worktreeBase)
        extras.worktreeBase = options.worktreeBase;
    if (options.workflow && !options.structuredOutput)
        extras.workflowChild = true;
    // Resolved here, not by each caller: mention and RPC spawns pass no `isolated`,
    // and the agent file's value must hold on every path.
    const isolated = agentConfig?.isolated ?? options.isolated;
    // Resolve extensions/skills: isolated overrides to false
    const extensions = isolated ? false : config.extensions;
    // Nulling excludes under isolated also suppresses the orphaned-exclude warning —
    // isolation is an intentional override, not a misconfiguration.
    const excludeExtensions = isolated ? undefined : config.excludeExtensions;
    const skills = isolated ? false : config.skills;
    // Skill preloading: when skills is string[], preload their content into prompt
    if (Array.isArray(skills)) {
        const loaded = preloadSkills(skills, configCwd);
        if (loaded.length > 0) {
            extras.skillBlocks = loaded;
        }
    }
    // The definition's deny list plus this spawn's. Built once: the memory check
    // below and the tool scoping after it must agree on what is denied.
    const deniedNames = [...(agentConfig?.disallowedTools ?? []), ...(deniedToolNames(options.disallowedTools) ?? [])];
    const disallowedSet = deniedNames.length > 0 ? new Set(deniedNames) : undefined;
    // Persistent memory: detect write capability and branch accordingly.
    // Account for disallowedTools — a tool in the base set but on the denylist is not truly available.
    if (agentConfig?.memory) {
        const existingNames = new Set(toolNames);
        const effectivelyHas = (name) => existingNames.has(name) && !disallowedSet?.has(name);
        const hasWriteTools = effectivelyHas("write") || effectivelyHas("edit");
        if (hasWriteTools) {
            // Read-write memory: add any missing memory tool names (read/write/edit)
            const extraNames = getMemoryToolNames(existingNames);
            if (extraNames.length > 0)
                toolNames = [...toolNames, ...extraNames];
            extras.memoryBlock = buildMemoryBlock(agentConfig.name, agentConfig.memory, configCwd);
        }
        else {
            // Read-only memory: only add read tool name, use read-only prompt
            const extraNames = getReadOnlyMemoryToolNames(existingNames);
            if (extraNames.length > 0)
                toolNames = [...toolNames, ...extraNames];
            extras.memoryBlock = buildReadOnlyMemoryBlock(agentConfig.name, agentConfig.memory, configCwd);
        }
    }
    // Nested delegation tools (opt-in, ownership-scoped). Empty unless the agent
    // set `allowed_subagents` and a nestedRuntime was provided — and never when
    // isolated. Their names collide with EXCLUDED_TOOL_NAMES by design, so the
    // scoping below re-admits them explicitly (registry deny + active-set narrow).
    const effectiveMaxDepth = options.nestedRuntime?.maxSubagentDepth ?? getMaxSubagentDepth();
    // At (or past) the cap this agent can never spawn, so it can never own a child
    // to fetch from or steer either — inject nothing rather than three tools whose
    // every call is an error. This is also what makes `maxSubagentDepth` 0/1 mean
    // "nesting off" instead of "nesting always fails".
    const nestedRuntime = options.nestedRuntime && options.nestedRuntime.depth < effectiveMaxDepth
        ? options.nestedRuntime
        : undefined;
    // A workflow agent running the built-in general-purpose (what an untyped
    // agent() gets) does not delegate: Claude Code's `workflow-subagent` drops the
    // Agent tool, and the workflow script is what fans out. A custom agent's own
    // `allowed_subagents` still applies.
    const builtinInWorkflow = options.workflow === true && agentConfig?.isDefault === true;
    const allowedSubagents = agentConfig?.allowedSubagents;
    const canDelegate = allowedSubagents && nestedRuntime && !isolated && !builtinInWorkflow;
    const shareParent = inherit && !disallowedSet?.has(SUBAGENT_TOOL_NAMES.PARENT_HISTORY);
    const files = canDelegate || (shareParent && parentHistory && !isolated) ? historyFiles() : undefined;
    const nestedTools = canDelegate
        ? createNestedSubagentTools({
            manager: nestedRuntime.manager,
            pi: options.pi,
            parentAgentId: nestedRuntime.parentAgentId,
            depth: nestedRuntime.depth,
            maxSubagentDepth: effectiveMaxDepth,
            allowedSubagents,
            files,
            configCwd,
        })
        : [];
    if (shareParent && parentHistory && files) {
        nestedTools.push(files.parentTool(parentHistory));
    }
    const nestedToolNames = new Set(nestedTools.map(tool => tool.name));
    // Build system prompt from agent config
    let systemPrompt;
    if (agentConfig) {
        systemPrompt = buildAgentPrompt(agentConfig, effectiveCwd, env, parentSystemPrompt, extras);
    }
    else {
        // Unknown type fallback: spread the canonical general-purpose config (defensive —
        // unreachable in practice since index.ts resolves unknown types before calling runAgent).
        const fallback = DEFAULT_AGENTS.get("general-purpose");
        if (!fallback)
            throw new Error(`No fallback config available for unknown type "${type}"`);
        systemPrompt = buildAgentPrompt({ ...fallback, name: type }, effectiveCwd, env, parentSystemPrompt, extras);
    }
    // When skills is string[], we've already preloaded them into the prompt.
    // Still pass noSkills: true since we don't need the skill loader to load them again.
    const noSkills = skills === false || Array.isArray(skills);
    const agentDir = getAgentDir();
    // Extension loading:
    // - true  → all default-discovered extensions
    // - false → none (noExtensions)
    // - string[] → loader-level allowlist. Bare names keep the matching
    //   default-discovered extension; path entries load that extension fresh;
    //   "*" keeps all default-discovered extensions. Excluded extensions never
    //   bind handlers or register tools (their factory still runs once).
    //
    // Suppress AGENTS.md/CLAUDE.md and APPEND_SYSTEM.md — upstream's
    // buildSystemPrompt() re-appends both AFTER systemPromptOverride, which
    // would defeat prompt_mode: replace and isolated: true. Parent context, if
    // wanted, reaches the subagent via prompt_mode: append (parentSystemPrompt
    // is embedded in systemPromptOverride) or inherit_context (conversation).
    // `ext:` selectors from the `tools:` CSV narrow which extension tools surface to
    // the LLM. They do NOT control loading — `extensions:` is the sole authority for
    // which extensions load. `ext:foo` against an extension that `extensions:` excluded
    // is an orphan and warns after reload. `isolated` means no extension tools at all.
    const { extNames, narrowing } = parseExtSelectors(isolated ? [] : (agentConfig?.extSelectors ?? []));
    const noExtensions = extensions === false;
    const extensionsSpec = Array.isArray(extensions)
        ? parseExtensionsSpec(extensions, configCwd)
        : undefined;
    const keepNames = extensionsSpec?.names ?? new Set();
    // `exclude_extensions:` is a denylist applied AFTER the include set — exclude wins.
    // Plain canonical names only (case-insensitive). Note: excluded extensions'
    // factories still run once during reload() (see comment above) — exclusion
    // suppresses handler binding and tool registration; it is not a sandbox.
    const excludeNames = new Set((excludeExtensions ?? []).map((n) => n.toLowerCase()));
    const hasExcludes = excludeNames.size > 0;
    // The override filters loaded extensions down to `keepNames` minus `excludeNames`.
    // It's only needed when we're neither loading everything without excludes
    // (`extensions: true` or a `"*"` wildcard) nor nothing (`noExtensions`).
    const loadAll = extensions === true || extensionsSpec?.wildcard === true;
    const additionalExtensionPaths = extensionsSpec?.paths.length ? extensionsSpec.paths : undefined;
    // Pre-filter discovered set, captured by the override — the exclude-typo warning
    // must compare against this, not the surviving set (absence from survivors is
    // an exclude *succeeding*).
    let discoveredNames;
    const extensionsOverride = noExtensions || (loadAll && !hasExcludes)
        ? undefined
        : (base) => {
            discoveredNames = new Set(base.extensions.flatMap((e) => extensionCanonicalNames(e.path)));
            return {
                ...base,
                extensions: base.extensions.filter((e) => {
                    if (e.path === `<inline:${SCOPE_GATE_NAME}>`)
                        return true; // ours, not the agent's
                    const canons = extensionCanonicalNames(e.path);
                    if (canons.some((n) => excludeNames.has(n)))
                        return false; // exclude wins
                    return loadAll || canons.some((n) => keepNames.has(n));
                }),
            };
        };
    // The child inherits the parent's project-trust decision. pi's SettingsManager
    // defaults to trusted, so without this a subagent in a project the user declined
    // to trust would load its `.pi` extensions and settings, and pi's built-in MCP
    // would start the stdio servers in its `.pi/mcp.json`.
    const projectTrusted = ctx.isProjectTrusted();
    const settingsManager = SettingsManager.create(configCwd, agentDir, { projectTrusted });
    // That trust covers the parent's project (`configCwd`), not a directory a spawn
    // was sent into. The session answers `ctx.isProjectTrusted()` for its own cwd,
    // which pi's MCP uses to read `<cwd>/.pi/mcp.json` — so a cross-directory session
    // keeps the parent project's settings but reports its cwd as untrusted. The
    // loader keeps the trusted manager: it loads the parent project's extensions.
    const sessionSettingsManager = resolve(effectiveCwd) === resolve(configCwd)
        ? settingsManager
        : Object.assign(SettingsManager.create(configCwd, agentDir, { projectTrusted }), {
            isProjectTrusted: () => false,
        });
    const nestedCallGate = {};
    const loader = new DefaultResourceLoader({
        settingsManager,
        // pi's CLI hands its built-in extensions to the loader it builds; this one starts
        // with none. Forwarded as `builtin:` resources they load as in the main session —
        // default-on, disabled by `-builtin:<name>` in settings — and the per-agent
        // allowlist filters them like any other extension. pi's `llama.cpp` built-in is
        // CLI-only (not exported). Fresh factories per spawn: MCP state lives in the closure.
        extensionFactories: [
            { name: "codemode", factory: createCodemodeExtension(), builtin: true, replaceable: true },
            { name: "tool-search", factory: createToolSearchExtension(), builtin: true, replaceable: true },
            { name: "mcp", factory: createMcpExtension(), builtin: true, replaceable: true },
            // Under `noExtensions` the static allowlist gates the registry itself.
            ...(noExtensions ? [] : [scopeGateExtension(nestedCallGate, files?.reset)]),
        ],
        // Mirrors pi's CLI: `--no-mcp` keeps MCP out of subagents too, and `--no-extensions`
        // keeps all the built-ins out. Discovered extensions still follow `extensions:`.
        disabledBuiltinExtensions: process.argv.some((a) => a === "--no-extensions" || a === "-ne")
            ? ["codemode", "tool-search", "mcp"]
            : process.argv.includes("--no-mcp")
                ? ["mcp"]
                : undefined,
        cwd: configCwd,
        agentDir,
        noExtensions,
        additionalExtensionPaths,
        extensionsOverride,
        noSkills,
        noPromptTemplates: true,
        noThemes: true,
        noContextFiles: true,
        systemPromptOverride: () => systemPrompt,
        appendSystemPromptOverride: () => [],
    });
    const reloaded = await stopper.within(runInChildSessionContext(() => loader.reload()));
    if (reloaded === GAVE_UP || stopper.stopped.aborted)
        throw stoppedDuringStartup();
    // Plain entries in `tools:` are expected to be built-in names (extension tools
    // go through `ext:`), so an unknown name there is unambiguously a typo. Previously
    // this produced a silently broken agent (#75) — pi-mono accepted the bogus name
    // into the allowlist, then dropped it at registration with no signal back.
    if (agentConfig?.builtinToolNames?.length) {
        const knownBuiltins = new Set(BUILTIN_TOOL_NAMES);
        for (const name of agentConfig.builtinToolNames) {
            if (!knownBuiltins.has(name)) {
                options.onToolActivity?.({
                    type: "end",
                    toolName: `tools-error:tool "${name}" requested by agent "${type}" is not a known built-in`,
                });
            }
        }
    }
    // MCP tools come from extensions, so with none loaded these entries cannot match.
    if (agentConfig?.mcpToolPatterns && noExtensions) {
        options.onToolActivity?.({
            type: "end",
            toolName: `tools-error:${agentConfig.mcpToolPatterns.join(", ")} requested by agent "${type}" need extensions, but it loads none`,
        });
    }
    // A subagent spawns mid-task, so a bad `extensions:`/`ext:` entry warns rather
    // than aborts. Two distinct misconfigurations to catch:
    //   - `extensions: [foo]` but no extension named foo was discovered (typo or
    //     path that failed to load — path entries fold their canonical name into
    //     `keepNames`, so this covers them too).
    //   - `tools: ext:foo` but foo isn't in the loaded set (because `extensions:`
    //     didn't include it). Since v0.9, `ext:` no longer pulls extensions in;
    //     loading is `extensions:`-authoritative.
    // An exclude_extensions: alongside extensions: false is contradictory — nothing
    // loads, so there is nothing to exclude.
    if (hasExcludes && noExtensions) {
        options.onToolActivity?.({
            type: "end",
            toolName: `extension-error:exclude_extensions has no effect for agent "${type}" — extensions: false loads nothing`,
        });
    }
    // Exclude typo check: compares against the PRE-filter discovered set (an excluded
    // name absent from the surviving set is the exclude working as intended). Also
    // flags path-like and "*" entries — excludes are plain names only.
    if (hasExcludes && discoveredNames) {
        for (const name of excludeNames) {
            if (!discoveredNames.has(name)) {
                options.onToolActivity?.({
                    type: "end",
                    toolName: `extension-error:exclude_extensions: "${name}" for agent "${type}" did not match any discovered extension`,
                });
            }
        }
    }
    if (keepNames.size > 0 || extNames.size > 0) {
        const survivingNames = new Set(loader.getExtensions().extensions.flatMap((e) => extensionCanonicalNames(e.path)));
        for (const name of keepNames) {
            if (!survivingNames.has(name)) {
                options.onToolActivity?.({
                    type: "end",
                    toolName: excludeNames.has(name)
                        ? `extension-error:extension "${name}" is in both extensions: and exclude_extensions: for agent "${type}" — exclude wins`
                        : `extension-error:extension "${name}" requested by agent "${type}" was not loaded`,
                });
            }
        }
        for (const name of extNames) {
            if (!survivingNames.has(name)) {
                options.onToolActivity?.({
                    type: "end",
                    toolName: `extension-error:ext:${name} referenced by agent "${type}" but extension "${name}" is not loaded (check extensions:/exclude_extensions:)`,
                });
            }
        }
    }
    // A reopened conversation carries the model and thinking level it ran with,
    // and createAgentSession restores both when none is passed — so a reopen keeps
    // them, as a live resume keeps its session's (#462). Only an explicit option
    // outranks them; the agent file and the parent do not.
    const reopening = options.resumeSessionFile !== undefined;
    // Resolve model: explicit option > (reopen: the session's own) > config.model > parent model
    const model = options.model ?? (reopening ? undefined : resolveDefaultModel(ctx.model, ctx.modelRegistry, agentConfig?.model));
    // Resolve thinking level: explicit option > (reopen: the session's own) > agent config > parent session level.
    // Without the parent step, an unset level falls through to pi's
    // defaultThinkingLevel (e.g. "max") instead of matching the spawning session.
    // Same idiom as mention-clone.ts.
    const thinkingLevel = options.thinkingLevel ?? (reopening ? undefined : agentConfig?.thinking ?? ctx.thinkingLevel);
    // The `agent({ schema })` contract: this child reports its answer by calling
    // StructuredOutput, and `structuredJson` below is what the caller reads. The
    // schema was already compiled by whoever asked for it, so a bad one failed
    // before any of this ran.
    const structuredCapture = options.structuredOutput ? createStructuredCapture() : undefined;
    const structuredTools = options.structuredOutput && structuredCapture
        ? [createStructuredOutputTool(options.structuredOutput, structuredCapture)]
        : [];
    const structuredToolNames = new Set(structuredTools.map(tool => tool.name));
    // Re-admitted together at every gate below. Kept as one set so a new injected
    // tool cannot be added to some of the three gates and forgotten at the rest.
    //
    // `disallowed_tools` is applied HERE rather than at the gates, because the two
    // kinds answer to it differently: a nested delegation tool is an opt-in the
    // agent's own frontmatter can take back, while StructuredOutput exists only
    // because this call asked for a schema — removing it would make the request
    // unsatisfiable by construction rather than merely restricted.
    const readmitToolNames = new Set([
        ...[...nestedToolNames].filter(name => !disallowedSet?.has(name)),
        ...structuredToolNames,
    ]);
    // As in Claude Code, refuse an agent whose `tools:` list resolved to nothing: with
    // no tool it can only narrate calls it cannot make. Extension tools register after
    // spawn (MCP once its servers connect), so they count as possible whenever an
    // extension they could come from loaded, or any `mcp__` entry can reach a bridge.
    const unrecognized = agentConfig?.builtinToolNames?.filter((n) => !BUILTIN_TOOL_NAMES.includes(n)) ?? [];
    // Resolving package aliases walks the filesystem. Only a possible zero-tool
    // refusal needs this second check, never the default worker with known tools.
    const loadedNames = new Set(unrecognized.length || extNames.size
        ? loader.getExtensions().extensions
            .filter((e) => e.path !== `<inline:${SCOPE_GATE_NAME}>`)
            .flatMap((e) => extensionCanonicalNames(e.path))
        : []);
    const unmatched = [...extNames].filter((n) => !loadedNames.has(n));
    // `extensions: false` and `isolated` load nothing, so `loadedNames` is empty then.
    const extensionToolsPossible = loadedNames.size > 0 &&
        (extNames.size === 0 || unmatched.length < extNames.size || !!agentConfig?.mcpToolPatterns);
    if ((unrecognized.length > 0 || unmatched.length > 0) &&
        toolNames.every((n) => !BUILTIN_TOOL_NAMES.includes(n) || disallowedSet?.has(n)) &&
        readmitToolNames.size === 0 &&
        !extensionToolsPossible) {
        const reasons = [
            unrecognized.length > 0 ? `unrecognized [${unrecognized.join(", ")}]` : "",
            unmatched.length > 0
                ? `recognized but matched no tools in this session [${unmatched.map((n) => `ext:${n}`).join(", ")}]`
                : "",
        ].filter(Boolean);
        throw new Error(`Agent '${type}' would be spawned with zero tools — refusing. Its tools list resolved to nothing: ` +
            `${reasons.join("; ")}. Fix the agent's tools frontmatter or pass a different subagent_type.`);
    }
    // ─── Tool scoping ───────────────────────────────────────────────────────
    //
    // Some extensions register their tools ASYNCHRONOUSLY, long after the
    // `loader.reload()` above: pi-mcp calls registerTool from `session_start`
    // (once its MCP servers connect), context-mode from `before_agent_start`.
    // That is deliberate on their part — eagerly spawning an MCP bridge during
    // extension discovery orphans child processes on pi's non-agent code paths
    // (--help, config, trust probing).
    //
    // So the tool set cannot be snapshotted here. pi's `allowedToolNames` gates
    // tool *registration* (`_refreshToolRegistry`'s `isAllowedTool`), not merely
    // the active set, and is frozen at construction — a name absent from the
    // snapshot is dropped forever, even once the tool actually registers (#125).
    //
    // Whenever extensions are in play we therefore:
    //   - leave `allowedToolNames` unset, so pi's live gate admits tools whenever
    //     they register;
    //   - express the name-stable, permanent part of the scope (our own
    //     orchestration tools, built-ins the agent didn't ask for, and
    //     `disallowedTools`) as `excludeTools`, which pi re-applies on every
    //     registry refresh;
    //   - enforce `ext:` narrowing on the ACTIVE set via the live `inScope()`
    //     predicate installed after bind — the active set is what the LLM sees,
    //     so a registry tool that is never activated is invisible and uncallable.
    //
    // `noExtensions`/`isolated` keeps the historical static allowlist: nothing
    // async can appear there, and a hard registry gate is the correct boundary.
    const builtinToolNameSet = new Set(toolNames);
    let sessionTools;
    let sessionExcludeTools;
    if (noExtensions) {
        // Strict allowlist: built-ins the agent asked for, plus any opt-in nested
        // tools (whose names would otherwise be dropped as EXCLUDED_TOOL_NAMES).
        sessionTools = [
            ...toolNames.filter((t) => !EXCLUDED_TOOL_NAMES.includes(t) && !disallowedSet?.has(t)),
            ...[...nestedToolNames].filter((t) => !disallowedSet?.has(t)),
            // Not filtered through `disallowedSet`, unlike the nested tools above:
            // the caller asked for a schema, and removing the only tool that can
            // satisfy it would make the request unsatisfiable by construction rather
            // than merely restricted.
            ...structuredToolNames,
        ];
    }
    else {
        // Deny the orchestration tools EXCEPT the nested ones this agent opted into —
        // those are injected as customTools and must survive the registry gate.
        const denyTools = new Set(EXCLUDED_TOOL_NAMES.filter((t) => !nestedToolNames.has(t)));
        // Keep only the built-ins the agent asked for — deny the rest.
        for (const name of BUILTIN_TOOL_NAMES) {
            if (!builtinToolNameSet.has(name))
                denyTools.add(name);
        }
        if (disallowedSet) {
            // disallowed_tools wins even over an opt-in nested tool of the same name.
            // Not over StructuredOutput, though — see the allowlist branch above.
            for (const name of disallowedSet) {
                if (!structuredToolNames.has(name))
                    denyTools.add(name);
            }
        }
        sessionExcludeTools = [...denyTools];
    }
    const configuredSessionDir = resolveConfiguredSessionDir(agentConfig?.sessionDir, effectiveCwd);
    const defaultSessionDir = process.env.PI_CODING_AGENT_SESSION_DIR ?? settingsManager.getSessionDir?.();
    // Frontmatter wins when it says anything; otherwise the project default,
    // which `rememberAgents` supplies for top-level agents only. Same precedence
    // as `outputTranscript`.
    const persistSession = agentConfig?.persistSession ?? (options.nested ? false : rememberAgents);
    const parentSessionFile = ctx.sessionManager?.getSessionFile?.();
    // `per-parent`: a folder named after the spawning session, beside its file.
    // A parent with no file (`--no-session`, a bare ctx) has nowhere to nest it,
    // so its children stay where pi would put them, as with `flat`.
    const parentSessionId = ctx.sessionManager?.getSessionId?.();
    const childSessionDir = configuredSessionDir
        ?? (sessionLayout === "per-parent" && parentSessionFile && parentSessionId
            ? join(dirname(parentSessionFile), parentSessionId)
            : defaultSessionDir);
    const sessionManager = options.resumeSessionFile
        // Reopening an existing conversation: the file already carries its own
        // header (cwd, parent) and history, so none of the create-time options
        // apply. `sessionDir` still matters where the copy goes when another
        // parent resumes it, and for a later /new or /branch off it.
        ? reopenSession(options.resumeSessionFile, parentSessionFile, childSessionDir)
        : persistSession
            ? SessionManager.create(effectiveCwd, childSessionDir, {
                // Optional metadata: `flat` children nest under their spawner in
                // `/resume`, and a resume compares it to tell whose child it is
                // (reopenSession). Until `rememberAgents` this ran solely for the rare
                // `persist_session: true` agent; now it runs for every spawn, so a
                // context without a session manager (a bare programmatic ctx) must
                // still persist rather than take the whole spawn down.
                parentSession: parentSessionFile,
            })
            : SessionManager.inMemory(effectiveCwd);
    // A missing model_change/assistant entry lets pi silently pick its own
    // default without reporting a fallback. Check the branch before creating it.
    const policy = agentConfig?.model;
    let expected = model && { provider: model.provider, id: model.id };
    if (reopening && policy !== undefined) {
        const pin = typeof policy === "string" ? resolveDefaultModel(ctx.model, ctx.modelRegistry, policy) : undefined;
        expected = recordedModel(sessionManager, pin?.api === "pi-virtual");
        const error = resumeModelError(ctx, agentConfig, expected, options.configCwd ?? ctx.cwd);
        if (error)
            throw new Error(error);
    }
    // Pi 0.80.8 replaced createAgentSession's modelRegistry option with
    // modelRuntime, but ExtensionContext still exposes only the registry facade.
    // Pass both so the full supported Pi range retains the parent's providers.
    const parentModelRuntime = ctx.modelRegistry.runtime;
    const sessionOpts = {
        cwd: effectiveCwd,
        agentDir,
        sessionManager,
        settingsManager: sessionSettingsManager,
        modelRegistry: ctx.modelRegistry,
        // `as never` is what keeps this assignable across the supported Pi range:
        // pre-0.80.8 the field exists only via the `modelRuntime?: unknown` shim
        // above, while newer Pi types it as `ModelRuntime` — a shape an opaque
        // `unknown` read off the private facade field can never satisfy.
        ...(parentModelRuntime !== undefined && { modelRuntime: parentModelRuntime }),
        model,
        tools: sessionTools,
        customTools: [...nestedTools, ...structuredTools],
        resourceLoader: loader,
    };
    if (sessionExcludeTools) {
        sessionOpts.excludeTools = sessionExcludeTools;
    }
    if (thinkingLevel) {
        sessionOpts.thinkingLevel = thinkingLevel;
    }
    const creating = runInChildSessionContext(() => createAgentSession(sessionOpts));
    const created = await stopper.within(creating);
    if (created === GAVE_UP || stopper.stopped.aborted) {
        // Not bound yet, so no `session_start` ran and a plain dispose is the whole teardown.
        creating.then(({ session }) => session.dispose(), () => { });
        throw stoppedDuringStartup();
    }
    const { session, modelFallbackMessage } = created;
    // Never send a saved conversation to a fallback provider.
    if (modelFallbackMessage) {
        session.dispose();
        throw new Error(`Agent not started: ${modelFallbackMessage}`);
    }
    if (files) {
        childHistory.set(session, files);
        onHistoryDisposal(session.sessionId, files.reset);
    }
    nestedCallGate.events?.emit("pi-background:child:v1", {
        attach: (background) => backgrounds.set(session, background),
    });
    stopper.attach(session);
    // Before bindExtensions, so session_start handlers already see the wrapper.
    installCacheRetention(session, agentConfig?.cacheRetention ?? getCacheRetention());
    const baseSessionName = agentConfig?.name ?? type;
    session.setSessionName(options.agentId ? `${baseSessionName}#${options.agentId.slice(0, 8)}` : baseSessionName);
    // Bind extensions so that session_start fires and extensions can initialize
    // (e.g. loading credentials, setting up state). Tool gating already happened
    // at session construction via the `tools:` allowlist above — no separate
    // post-bind filter is needed. All ExtensionBindings fields are optional.
    options.onSessionBinding?.();
    const binding = session.bindExtensions({
        onError: (err) => {
            options.onToolActivity?.({
                type: "end",
                toolName: `extension-error:${err.extensionPath}`,
            });
        },
    });
    // Returned rather than thrown: `session_start` handlers have run or are
    // running, so the session must reach the manager, whose teardown emits
    // `session_shutdown` (#242). The tool scope below is never installed, so the
    // manager must not keep it for a resume either.
    const unbound = { responseText: "", session, aborted: false, steered: false, unboundSession: true };
    try {
        if (await stopper.within(binding) === GAVE_UP)
            return { ...unbound, abandoned: ended(binding) };
    }
    catch (error) {
        const failure = error instanceof Error ? error.message : String(error);
        return { ...unbound, failure: failure || "Agent not started: extension binding failed." };
    }
    if (stopper.stopped.aborted)
        return unbound;
    if (policy !== undefined && expected && (session.model?.provider !== expected.provider || session.model.id !== expected.id ||
        (Array.isArray(policy) && session.model.api === "pi-virtual"))) {
        const failure = `Agent not started: session did not select "${expected.provider}/${expected.id}".`;
        return { ...unbound, failure };
    }
    // With `allowedToolNames` unset, the registry is scoped by `excludeTools` but
    // the ACTIVE set still needs managing: pi activates only its four default
    // built-ins at turn 1, and `ext:` narrowing has no registry-level expression
    // (we can't deny the name of a tool that hasn't registered yet). Both are
    // handled below by re-deriving scope from the loader's live extension maps —
    // `registerTool` writes into those same maps, so late arrivals are judged too.
    if (!noExtensions) {
        installExtensionToolScope(session, {
            loader,
            toolNames,
            disallowedSet,
            extNames,
            narrowing,
            mcpToolPatterns: isolated ? undefined : agentConfig?.mcpToolPatterns,
            readmitToolNames,
            nestedCallGate,
        });
    }
    options.onSessionCreated?.(session);
    const run = observeRun(session, { ...options, maxTurns: resolveEffectiveMaxTurns(type, options.maxTurns) }, stopper);
    // Isolated and text-only hosts cannot expose a history file.
    const effectivePrompt = shareParent && (isolated || !parentHistory) ? buildParentContext(ctx, parentHistory) + prompt : prompt;
    let structuredRetried = false;
    let abandoned;
    const promptWithin = prompter(session, stopper, prompting => { abandoned = prompting; });
    try {
        // A signal that fired before this point never calls the listener above, and
        // pi's `session.abort()` is a no-op until a run is active — so a child whose
        // parent is already gone is not prompted at all.
        if (options.signal?.aborted !== true)
            await promptWithin(effectivePrompt);
        // Drain both nested children and Background watches before returning
        // an answer, including any started by a structured-output retry.
        const drain = () => drainChildren(session, nestedTools && nestedRuntime ? { manager: nestedRuntime.manager, parentAgentId: nestedRuntime.parentAgentId } : undefined, run, stopper.stopped, 0, // a fresh agent: every child is this run's
        promptWithin);
        await drain();
        // One more prompt when a schema was asked for and nothing usable came back
        // — the model answered in prose, or only ever called the tool invalidly.
        // Inside this `try`, so the turn tracking, the text collector and above all
        // the abort forwarding are still live: torn down first, a retry would be
        // unkillable. A run its own extension aborted (`ctx.abort()`, #494) is not
        // asked again: the retry would override the abort.
        if (structuredCapture !== undefined && structuredCapture.json === undefined
            && !run.aborted && options.signal?.aborted !== true && run.outcome().failure === undefined) {
            structuredRetried = true;
            if (await promptWithin(structuredRetryPrompt(structuredCapture)))
                await drain();
        }
    }
    finally {
        run.unsubscribe();
    }
    const { text: responseText, failure, modelStopReason, partial } = run.outcome();
    // A child asked for structured output that never gave any has failed, however
    // articulate its prose was. Reported through `failure` so it travels the same
    // path as a provider error rather than arriving as a successful empty answer.
    const structuredFailure = structuredCapture !== undefined && structuredCapture.json === undefined
        ? structuredCapture.lastError !== undefined
            ? `The agent's StructuredOutput call did not match the required schema: ${structuredCapture.lastError}`
            : "The agent did not report its answer through StructuredOutput."
        : undefined;
    return {
        responseText,
        session,
        aborted: run.aborted,
        steered: run.steered,
        limit: run.limit,
        ...(abandoned ? { abandoned } : {}),
        modelStopReason,
        partial,
        // A validated workflow payload is independent of the final prose.
        failure: modelStopReason === "length" && structuredCapture?.json !== undefined ? undefined : failure ?? structuredFailure,
        ...(structuredCapture?.json !== undefined ? { structuredJson: structuredCapture.json } : {}),
        ...(structuredRetried ? { structuredRetried } : {}),
    };
}
/**
 * Send a new prompt to an existing session (resume). A fresh run of the same
 * agent: the turn limit is resolved as `runAgent` resolves it — an explicit
 * `maxTurns`, else the agent type's own `max_turns`, else the project default
 * — and counted from this prompt (#368).
 */
export async function resumeAgent(session, prompt, options) {
    const startedAt = Date.now();
    const stopper = createStopper();
    stopper.attach(session);
    const run = observeRun(session, { ...options, maxTurns: resolveEffectiveMaxTurns(options.type, options.maxTurns) }, stopper);
    const cleanupAbort = forwardAbortSignal(stopper, options.signal);
    let abandoned;
    const promptWithin = prompter(session, stopper, prompting => { abandoned = prompting; });
    try {
        // Already aborted: not prompted, as in `runAgent`.
        if (options.signal?.aborted !== true)
            await promptWithin(prompt);
        await drainChildren(session, options.children, run, stopper.stopped, startedAt, promptWithin);
    }
    finally {
        run.unsubscribe();
        cleanupAbort();
        await stopper.dispose();
    }
    return {
        ...run.outcome(),
        aborted: run.aborted,
        steered: run.steered,
        limit: run.limit,
        ...(abandoned ? { abandoned } : {}),
    };
}
/**
 * Send a steering message to a running subagent.
 * The message will interrupt the agent after its current tool execution.
 */
export async function steerAgent(session, message) {
    await session.steer(message);
}
