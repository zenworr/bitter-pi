// Persistence for pi-subagents operational settings.
// - Global:  ~/.pi/agent/subagents.json (via getAgentDir()) — machine-wide defaults
// - Project: <cwd>/.pi/subagents.json — per-project overrides; wins over global on load
// /agents → Settings writes the scope the page is switched to (Tab). It opens
// on the project file when the project already has one, and on the global
// file otherwise — a settings change must not leave a `.pi` directory in every
// repo the user happens to be in unless they chose Project (#391). Only the
// keys that changed are merged into the file: the global file is shared by
// every pi session, and writing a whole snapshot would revert other sessions'
// changes and freeze built-in defaults into it.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { NO_FALLBACK } from "./agent-types.js";
const VALID_JOIN_MODES = new Set(["async", "group", "smart"]);
const VALID_TOOL_DESCRIPTION_MODES = new Set(["full", "compact", "custom"]);
const VALID_WORKFLOW_TOOL_EXPOSURE_MODES = new Set(["skill", "inline", "deferred"]);
const VALID_WIDGET_MODES = new Set(["all", "background", "off"]);
const VALID_VIEWER_MARKDOWN_MODES = new Set(["off", "assistant", "all"]);
const VALID_AGENT_MENTION_MODES = new Set(["model", "direct", "off"]);
const VALID_CACHE_RETENTIONS = new Set(["inherit", "none", "short", "long"]);
const VALID_SESSION_LAYOUTS = new Set(["per-parent", "flat"]);
// Sanity ceilings — prevent hand-edited configs from asking for values that
// make no operational sense (e.g. 1e6 concurrent subagents). Permissive enough
// that any realistic power-user setting passes through.
const MAX_CONCURRENT_CEILING = 1024;
const MAX_TURNS_CEILING = 10_000;
const GRACE_TURNS_CEILING = 1_000;
const HEADLESS_WAIT_MINUTES_CEILING = 24 * 60;
const SUBAGENT_DEPTH_CEILING = 16;
/**
 * The accepted range of each number setting, inclusive. Loading drops a value
 * outside it, and `/agents` → Settings refuses to type one, so a value the menu
 * saves always survives a restart. A floor of 0 is where 0 is meaningful:
 * "unlimited" for the foreground/nested caps and max turns, "nesting off" for depth.
 */
export const NUMERIC_SETTING_BOUNDS = {
    maxConcurrent: { min: 1, max: MAX_CONCURRENT_CEILING },
    maxConcurrentForeground: { min: 0, max: MAX_CONCURRENT_CEILING },
    maxConcurrentNested: { min: 0, max: MAX_CONCURRENT_CEILING },
    defaultMaxTurns: { min: 0, max: MAX_TURNS_CEILING },
    graceTurns: { min: 1, max: GRACE_TURNS_CEILING },
    headlessWaitMinutes: { min: 0, max: HEADLESS_WAIT_MINUTES_CEILING },
    maxSubagentDepth: { min: 0, max: SUBAGENT_DEPTH_CEILING },
};
/** A typed `/agents → Settings` row: its id is the setting it writes. */
export const isNumericSettingKey = (id) => Object.hasOwn(NUMERIC_SETTING_BOUNDS, id);
/**
 * The value each setting has when no settings file sets it, as the session
 * snapshot reports it — `/agents` → Settings resets a row to this once Del has
 * removed the key from every file. Every key is listed; `undefined` marks one
 * that is unset by default (fallback = general-purpose, workflows and package
 * gates on, and workflows still free to yield to another extension's tool).
 * `test/settings-defaults.test.ts` checks it against a boot with no files.
 */
export const SETTING_DEFAULTS = {
    maxConcurrent: 10,
    maxConcurrentForeground: 0,
    maxConcurrentNested: 10,
    defaultMaxTurns: 0,
    graceTurns: 5,
    headlessWaitMinutes: 0,
    defaultJoinMode: "smart",
    backgroundByDefault: true,
    schedulingEnabled: true,
    scopeModels: false,
    strictAgentFiles: false,
    disableDefaultAgents: false,
    toolDescriptionMode: "full",
    workflowToolExposure: "inline",
    fleetView: true,
    agentMentions: "model",
    rememberAgents: true,
    sessionLayout: "per-parent",
    cacheRetention: "inherit",
    widgetMode: "background",
    outputTranscript: false,
    worktreeIsolation: true,
    workflowsEnabled: undefined,
    maxSubagentDepth: 2,
    fallbackSubagent: undefined,
    reportUsage: false,
    showCost: false,
    showModel: false,
    viewerMarkdown: "assistant",
    packageAgents: undefined,
    packageWorkflows: undefined,
};
/**
 * Normalize a package gate: a boolean passes through, an array is trimmed to its
 * non-empty string entries, a bare string becomes a one-entry allowlist, and
 * anything else is dropped.
 *
 * The two coercions exist for the same reason: this setting's default is `true`,
 * so *dropping* a malformed value silently admits every package — the opposite
 * of what someone narrowing the gate meant. So an array that trims to empty is
 * kept as `[]` (matching nothing, like `false`) rather than dropped, and
 * `"my-package"` — the obvious typo for a one-entry list — is read as
 * `["my-package"]` rather than widened to everything.
 */
function sanitizePackageGate(val) {
    if (typeof val === "boolean")
        return val;
    if (typeof val === "string")
        return val.trim() ? [val.trim()] : [];
    if (!Array.isArray(val))
        return undefined;
    return val.filter((e) => typeof e === "string").map(e => e.trim()).filter(Boolean);
}
/** Drop fields that don't match the expected shape. Silent — garbage becomes absent. */
function sanitize(raw) {
    if (!raw || typeof raw !== "object")
        return {};
    const r = raw;
    const out = {};
    for (const [key, { min, max }] of Object.entries(NUMERIC_SETTING_BOUNDS)) {
        const v = r[key];
        if (Number.isInteger(v) && v >= min && v <= max)
            out[key] = v;
    }
    if (typeof r.defaultJoinMode === "string" && VALID_JOIN_MODES.has(r.defaultJoinMode)) {
        out.defaultJoinMode = r.defaultJoinMode;
    }
    if (typeof r.backgroundByDefault === "boolean") {
        out.backgroundByDefault = r.backgroundByDefault;
    }
    if (typeof r.schedulingEnabled === "boolean") {
        out.schedulingEnabled = r.schedulingEnabled;
    }
    if (typeof r.scopeModels === "boolean") {
        out.scopeModels = r.scopeModels;
    }
    if (typeof r.strictAgentFiles === "boolean") {
        out.strictAgentFiles = r.strictAgentFiles;
    }
    if (typeof r.disableDefaultAgents === "boolean") {
        out.disableDefaultAgents = r.disableDefaultAgents;
    }
    if (typeof r.toolDescriptionMode === "string" && VALID_TOOL_DESCRIPTION_MODES.has(r.toolDescriptionMode)) {
        out.toolDescriptionMode = r.toolDescriptionMode;
    }
    if (typeof r.workflowToolExposure === "string" && VALID_WORKFLOW_TOOL_EXPOSURE_MODES.has(r.workflowToolExposure)) {
        out.workflowToolExposure = r.workflowToolExposure;
    }
    if (typeof r.fleetView === "boolean") {
        out.fleetView = r.fleetView;
    }
    // Was a boolean before the `model` mode existed. A hand-written or
    // previously-written `true` means "on", which is now the default `model`.
    if (typeof r.agentMentions === "boolean") {
        out.agentMentions = r.agentMentions ? "model" : "off";
    }
    else if (typeof r.agentMentions === "string" && VALID_AGENT_MENTION_MODES.has(r.agentMentions)) {
        out.agentMentions = r.agentMentions;
    }
    if (typeof r.rememberAgents === "boolean") {
        out.rememberAgents = r.rememberAgents;
    }
    if (typeof r.sessionLayout === "string" && VALID_SESSION_LAYOUTS.has(r.sessionLayout)) {
        out.sessionLayout = r.sessionLayout;
    }
    if (typeof r.cacheRetention === "string" && VALID_CACHE_RETENTIONS.has(r.cacheRetention)) {
        out.cacheRetention = r.cacheRetention;
    }
    if (typeof r.widgetMode === "string" && VALID_WIDGET_MODES.has(r.widgetMode)) {
        out.widgetMode = r.widgetMode;
    }
    if (typeof r.outputTranscript === "boolean") {
        out.outputTranscript = r.outputTranscript;
    }
    if (typeof r.worktreeIsolation === "boolean") {
        out.worktreeIsolation = r.worktreeIsolation;
    }
    if (typeof r.reportUsage === "boolean") {
        out.reportUsage = r.reportUsage;
    }
    if (typeof r.showCost === "boolean") {
        out.showCost = r.showCost;
    }
    if (typeof r.showModel === "boolean") {
        out.showModel = r.showModel;
    }
    if (typeof r.viewerMarkdown === "string" && VALID_VIEWER_MARKDOWN_MODES.has(r.viewerMarkdown)) {
        out.viewerMarkdown = r.viewerMarkdown;
    }
    if (typeof r.workflowsEnabled === "boolean") {
        out.workflowsEnabled = r.workflowsEnabled;
    }
    const packageAgents = sanitizePackageGate(r.packageAgents);
    if (packageAgents !== undefined)
        out.packageAgents = packageAgents;
    const packageWorkflows = sanitizePackageGate(r.packageWorkflows);
    if (packageWorkflows !== undefined)
        out.packageWorkflows = packageWorkflows;
    if (r.fallbackSubagent === false) {
        // The only non-string spelling worth accepting: a boolean would otherwise be
        // dropped, silently leaving the PERMISSIVE default in place. Every string is
        // an agent name except the `none` sentinel, which the resolver recognizes —
        // so a mistaken "off" fails loudly at dispatch instead of meaning something
        // different here than it does there.
        out.fallbackSubagent = NO_FALLBACK;
    }
    else if (typeof r.fallbackSubagent === "string" && r.fallbackSubagent.trim()) {
        out.fallbackSubagent = r.fallbackSubagent.trim();
    }
    return out;
}
function globalPath() {
    return join(getAgentDir(), "subagents.json");
}
function projectPath(cwd) {
    return join(cwd, ".pi", "subagents.json");
}
/**
 * Read a settings file. Missing file is silent (returns `{}`). A file that
 * exists but can't be parsed emits a warning to stderr so users aren't
 * silently reverted to defaults — and still returns `{}` so startup proceeds.
 */
function readSettingsFile(path) {
    if (!existsSync(path))
        return {};
    try {
        return sanitize(JSON.parse(readFileSync(path, "utf-8")));
    }
    catch (err) {
        const reason = err instanceof Error ? err.message : String(err);
        console.warn(`[pi-subagents] Ignoring malformed settings at ${path}: ${reason}`);
        return {};
    }
}
/** The scope a save targets unless one is chosen: project if its file exists, else global (#391). */
export function defaultSettingsScope(cwd = process.cwd()) {
    return existsSync(projectPath(cwd)) ? "project" : "global";
}
/** The file a scope reads and writes. */
export function settingsFilePath(scope, cwd = process.cwd()) {
    return scope === "project" ? projectPath(cwd) : globalPath();
}
/** Load merged settings: global provides defaults, project overrides. */
export function loadSettings(cwd = process.cwd()) {
    return { ...readSettingsFile(globalPath()), ...readSettingsFile(projectPath(cwd)) };
}
/**
 * Which file supplies each key's loaded value: `project` when the project file
 * sets it (it wins on load), else `global`. A key absent from both is at its
 * shipped default. Invalid values are dropped before this, as on load.
 */
export function settingSources(cwd = process.cwd()) {
    const sources = {};
    for (const key of Object.keys(readSettingsFile(globalPath())))
        sources[key] = "global";
    for (const key of Object.keys(readSettingsFile(projectPath(cwd))))
        sources[key] = "project";
    return sources;
}
/**
 * The keys whose value differs between two snapshots. A key that became
 * unset is present with `undefined`, which `saveSettings` reads as "remove".
 */
export function changedSettings(previous, next) {
    const changes = {};
    for (const key of new Set([...Object.keys(previous), ...Object.keys(next)])) {
        const before = previous[key];
        const after = next[key];
        if (JSON.stringify(before) !== JSON.stringify(after))
            changes[key] = after;
    }
    return changes;
}
/**
 * Merge changed settings into the file of `scope`, which defaults to
 * `defaultSettingsScope`: an explicit `project` creates `.pi/subagents.json`
 * on the first change, the default never does (#391). The target is re-read and
 * only the given keys are set — or removed, when a key's value is `undefined`
 * — so other keys in the file, including ones another session wrote, survive.
 * `applied` is the setting the user just set. It is written too when the file
 * stores a different value for it: the value may be unchanged in memory (it
 * was set in the other scope first) while the chosen file still disagrees.
 * A target that exists but is not a JSON object is left untouched.
 * Returns the scope written, or `undefined` if the write failed so the caller
 * can surface a warning — persistence isn't fatal but isn't silent.
 */
export function saveSettings(changes, cwd = process.cwd(), scope = defaultSettingsScope(cwd), applied = {}) {
    const path = settingsFilePath(scope, cwd);
    try {
        const current = existsSync(path) ? JSON.parse(readFileSync(path, "utf-8")) : {};
        if (typeof current !== "object" || current === null || Array.isArray(current))
            return undefined;
        const stored = current;
        const stale = Object.entries(applied).filter(([key, value]) => key in stored && JSON.stringify(stored[key]) !== JSON.stringify(value));
        const writes = { ...Object.fromEntries(stale), ...changes };
        // Nothing to write — the file already agrees with what is in effect; don't
        // rewrite it, or create an empty one.
        if (Object.keys(writes).length === 0)
            return scope;
        mkdirSync(dirname(path), { recursive: true });
        // An `undefined` change overrides the file's value and is then dropped by
        // JSON.stringify — that is how a key is removed.
        writeFileSync(path, JSON.stringify({ ...stored, ...writes }, null, 2), "utf-8");
        return scope;
    }
    catch {
        return undefined;
    }
}
/** Apply persisted settings to the in-memory state via caller-supplied setters. */
export function applySettings(s, appliers) {
    if (typeof s.maxConcurrent === "number")
        appliers.setMaxConcurrent(s.maxConcurrent);
    if (typeof s.maxConcurrentForeground === "number") {
        appliers.setMaxConcurrentForeground(s.maxConcurrentForeground);
    }
    if (typeof s.maxConcurrentNested === "number")
        appliers.setMaxConcurrentNested(s.maxConcurrentNested);
    if (typeof s.defaultMaxTurns === "number")
        appliers.setDefaultMaxTurns(s.defaultMaxTurns);
    if (typeof s.graceTurns === "number")
        appliers.setGraceTurns(s.graceTurns);
    if (typeof s.headlessWaitMinutes === "number")
        appliers.setHeadlessWaitMinutes(s.headlessWaitMinutes);
    if (typeof s.maxSubagentDepth === "number")
        appliers.setMaxSubagentDepth(s.maxSubagentDepth);
    if (typeof s.fallbackSubagent === "string")
        appliers.setFallbackSubagent(s.fallbackSubagent);
    if (s.defaultJoinMode)
        appliers.setDefaultJoinMode(s.defaultJoinMode);
    if (typeof s.backgroundByDefault === "boolean")
        appliers.setBackgroundByDefault(s.backgroundByDefault);
    if (typeof s.schedulingEnabled === "boolean")
        appliers.setSchedulingEnabled(s.schedulingEnabled);
    if (typeof s.scopeModels === "boolean")
        appliers.setScopeModels(s.scopeModels);
    if (typeof s.strictAgentFiles === "boolean")
        appliers.setStrictAgentFiles(s.strictAgentFiles);
    if (typeof s.disableDefaultAgents === "boolean")
        appliers.setDisableDefaultAgents(s.disableDefaultAgents);
    if (s.toolDescriptionMode)
        appliers.setToolDescriptionMode(s.toolDescriptionMode);
    if (s.workflowToolExposure)
        appliers.setWorkflowToolExposure(s.workflowToolExposure);
    if (typeof s.fleetView === "boolean")
        appliers.setFleetView(s.fleetView);
    if (s.agentMentions)
        appliers.setAgentMentions(s.agentMentions);
    if (typeof s.rememberAgents === "boolean")
        appliers.setRememberAgents(s.rememberAgents);
    if (s.sessionLayout)
        appliers.setSessionLayout(s.sessionLayout);
    if (s.cacheRetention)
        appliers.setCacheRetention(s.cacheRetention);
    if (s.widgetMode)
        appliers.setWidgetMode(s.widgetMode);
    if (typeof s.outputTranscript === "boolean")
        appliers.setOutputTranscript(s.outputTranscript);
    if (typeof s.worktreeIsolation === "boolean")
        appliers.setWorktreeIsolation(s.worktreeIsolation);
    if (typeof s.reportUsage === "boolean")
        appliers.setReportUsage(s.reportUsage);
    if (typeof s.showCost === "boolean")
        appliers.setShowCost(s.showCost);
    if (typeof s.showModel === "boolean")
        appliers.setShowModel(s.showModel);
    if (s.viewerMarkdown)
        appliers.setViewerMarkdown(s.viewerMarkdown);
    if (typeof s.workflowsEnabled === "boolean")
        appliers.setWorkflowsEnabled(s.workflowsEnabled);
    if (s.packageAgents !== undefined)
        appliers.setPackageAgents(s.packageAgents);
    if (s.packageWorkflows !== undefined)
        appliers.setPackageWorkflows(s.packageWorkflows);
}
/**
 * Format the user-facing toast for a settings mutation. Pure function —
 * routes the success/failure of `saveSettings` into the right message + level
 * so the UI layer (index.ts) stays a thin wire between input and notification.
 */
export function persistToastFor(successMsg, scope, shadowed = false) {
    if (!scope)
        return { message: `${successMsg} (session only; failed to persist)`, level: "warning" };
    const note = shadowed ? "; project settings override it" : "";
    return { message: `${successMsg} (saved to ${scope} settings${note})`, level: "info" };
}
/**
 * Load merged settings, apply them to in-memory state, and emit the
 * `subagents:settings_loaded` lifecycle event. Returns the loaded settings so
 * callers can log/inspect. Extension init wires this once.
 */
export function applyAndEmitLoaded(appliers, emit, cwd = process.cwd()) {
    const settings = loadSettings(cwd);
    applySettings(settings, appliers);
    emit("subagents:settings_loaded", { settings });
    return settings;
}
/**
 * Persist what changed between the last saved snapshot and the current one,
 * emit the `subagents:settings_changed` event (regardless of persist outcome
 * so listeners see the in-memory change), and return the toast the UI should
 * display plus whether the write landed. Event payload carries the full
 * snapshot and the same `persisted` flag so listeners can react to failures.
 */
export function saveAndEmitChanged(snapshot, previous, successMsg, emit, cwd = process.cwd(), target, applied = {}) {
    const changes = changedSettings(previous, snapshot);
    const scope = saveSettings(changes, cwd, target, applied);
    const persisted = scope !== undefined;
    emit("subagents:settings_changed", { settings: snapshot, persisted });
    // A changed value saved to global that the project file overrides holds only
    // for this session; say so rather than let the next restart revert it
    // silently. An unchanged value is already what the next start loads.
    const project = scope === "global" ? readSettingsFile(projectPath(cwd)) : {};
    const shadowed = Object.keys(changes).some((key) => key in project);
    return { ...persistToastFor(successMsg, scope, shadowed), persisted };
}
