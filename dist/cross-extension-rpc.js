/**
 * Cross-extension RPC handlers for the subagents extension.
 *
 * Exposes ping, spawn, stop, consume, steer, get, list, workflow_get, and
 * workflow_list RPCs over the pi.events event bus, using per-request scoped
 * reply channels.
 *
 * Reply envelope follows pi-mono convention:
 *   success → { success: true, data?: T }
 *   error   → { success: false, error: string }
 *
 * @see docs/rpc.md — the caller-facing integration reference: spawn options
 * (including the fields spawnTopLevel strips), every error string, the
 * completion-notification race, and what protocol version 2 does not promise.
 */
import { isTopLevelAgent } from "./agent-manager.js";
import { getAgentConfig, resolveSpawnType } from "./agent-types.js";
import { resolveAgentInvocationConfig } from "./invocation-config.js";
import { resolveScopedModel } from "./model-scope.js";
import { toSubagentInfo } from "./subagent-info.js";
/** RPC protocol version — bumped when the envelope or method contracts change. */
export const PROTOCOL_VERSION = 2;
/**
 * How long `subagents:rpc:stop` waits for the stopped agent and the agents it
 * owns to settle before replying `{ settled: false }`. Below the 10 s pi-tasks
 * gives the stop reply, so a slow settle never reads to it as a failed stop.
 */
export const STOP_SETTLE_TIMEOUT_MS = 5_000;
/** The largest `settleTimeoutMs` a `subagents:rpc:stop` caller can ask for. */
export const STOP_SETTLE_TIMEOUT_MAX_MS = 60_000;
/**
 * What this build supports, on the `ping` reply. The envelope and spawn
 * contract are still `PROTOCOL_VERSION` 2; these name the additions a caller
 * may need to detect. A missing `features` array means a build older than all
 * of them. Append only: a consumer checks `features.includes(...)`.
 */
export const FEATURES = [
    "consume",
    "steer",
    "get",
    "list",
    "owned-lifecycle",
    "stop-settles",
    "settling",
    "notification-pending",
    "workflow-events",
    "workflow-get",
    "workflow-list",
    "workflow-result",
    "workflow-args",
    "workflow-logs",
    "delivery-pending",
    "saved-records",
];
/** Shared by bus and Symbol spawns. Never trust a caller's Model object as
 * the transport for a listed ID: resolve it back through the active registry. */
export function programmaticModel(ctx, type, override) {
    const dispatch = resolveSpawnType(type);
    if (!dispatch.ok)
        throw new Error(dispatch.message);
    const config = getAgentConfig(dispatch.type);
    // RPC has always accepted null to mean omitted.
    if (override == null && config?.model === undefined)
        return override;
    let input;
    if (typeof override === "string")
        input = override;
    else if (override != null) {
        if (typeof override !== "object" || !("provider" in override) || !("id" in override)
            || typeof override.provider !== "string" || override.provider.includes("/") || typeof override.id !== "string") {
            throw new Error("Invalid model override: expected provider/model ID.");
        }
        input = `${override.provider}/${override.id}`;
    }
    if (!ctx.modelRegistry)
        throw new Error(`Model override "${input}" provided but ctx.modelRegistry is unavailable`);
    const selection = resolveScopedModel(ctx, config, resolveAgentInvocationConfig(config, { model: input }), ctx.cwd ?? process.cwd());
    if (typeof selection === "string")
        throw new Error(selection);
    if (selection.warning)
        ctx.ui?.notify(selection.warning, "warning");
    return selection.model;
}
/**
 * Wire a single RPC handler: listen on `channel`, run `fn(params)`,
 * emit the reply envelope on `channel:reply:${requestId}`.
 */
function handleRpc(events, channel, fn) {
    return events.on(channel, async (raw) => {
        const params = raw;
        try {
            const data = await fn(params);
            const reply = { success: true };
            if (data !== undefined)
                reply.data = data;
            events.emit(`${channel}:reply:${params.requestId}`, reply);
        }
        catch (err) {
            events.emit(`${channel}:reply:${params.requestId}`, {
                success: false, error: err?.message ?? String(err),
            });
        }
    });
}
/**
 * Register ping, spawn, stop, consume, steer, get, and list RPC handlers on the event bus.
 * Returns unsub functions for cleanup.
 */
export function registerRpcHandlers(deps) {
    const { events, pi, getCtx, manager, workflows } = deps;
    const unsubPing = handleRpc(events, "subagents:rpc:ping", () => {
        return { version: PROTOCOL_VERSION, features: [...FEATURES] };
    });
    const unsubSpawn = handleRpc(events, "subagents:rpc:spawn", async ({ type, prompt, options }) => {
        const ctx = getCtx();
        if (!ctx)
            throw new Error("No active session");
        deps.reloadAgents?.();
        const model = programmaticModel(ctx, type, options?.model);
        const id = manager.spawn(pi, ctx, type, prompt, model === undefined ? options ?? {} : { ...options, model });
        // With isolation: "worktree" the agent starts asynchronously — wait for
        // it, so a strict-isolation failure is still an error envelope rather
        // than an id for an agent that never ran.
        await manager.awaitStartup(id);
        return { id };
    });
    // Only the session's own agents are this RPC's to stop or steer. A nested
    // child or a workflow's agent is owned by something that is *waiting on it*,
    // and aborting or redirecting it out from under that owner turns another
    // extension's request into a failed step here. A live boundary: the
    // lifecycle events and `list` hand out every agent's id, owned ones
    // included, so a caller can name one it does not own. Same
    // refuse-what-we-should-not-touch stance as `consume` below.
    const assertOwned = (agentId) => {
        const record = manager.getRecord(agentId);
        if (!record)
            throw new Error("Agent not found");
        if (!isTopLevelAgent(record))
            throw new Error("Agent is owned by another agent or workflow");
    };
    const unsubStop = handleRpc(events, "subagents:rpc:stop", async ({ agentId, settleTimeoutMs }) => {
        if (settleTimeoutMs !== undefined && (typeof settleTimeoutMs !== "number" || !Number.isFinite(settleTimeoutMs))) {
            throw new Error("settleTimeoutMs must be a number of milliseconds");
        }
        const timeoutMs = Math.min(Math.max(settleTimeoutMs ?? STOP_SETTLE_TIMEOUT_MS, 0), STOP_SETTLE_TIMEOUT_MAX_MS);
        assertOwned(agentId);
        // `abort` returns false for a record that is neither running nor queued.
        // If its tree is still settling, this is a repeat stop after
        // `settled: false`, and it waits again. Otherwise the agent has finished:
        // not "not found", since the lookup above proved it exists.
        if (!manager.abort(agentId) && !manager.isSettling(agentId))
            throw new Error("Agent is not running");
        // Stop means stopped: the reply waits until no tool call of this agent
        // or of any agent it owns can still land (#443). A caller that does not
        // care need not await it. `settled: false` says the bound passed first
        // and something may still be running; `get` then shows `settling`.
        return { settled: await manager.waitForSettled(agentId, timeoutMs) };
    });
    // A caller that has already shown the model an agent's result — pi-tasks'
    // TaskOutput is the one in practice — says so here, so the completion
    // notification for that same result is not delivered on top of it and does
    // not cost the parent a turn. Deliberately outside the ping version
    // handshake: an extension built against protocol v2 simply never calls it.
    const unsubConsume = handleRpc(events, "subagents:rpc:consume", ({ agentId }) => {
        if (!manager.consumeResult(agentId))
            throw new Error("Agent not found or still running");
    });
    // An extension that spawned an agent over the bus and then learns something
    // that agent needs — a second CI failure on the head it is already fixing, a
    // review that landed mid-run — can hand it over instead of spawning a second
    // agent for the same work or dropping the fact. Additive: a caller detects
    // it through `FEATURES` on ping, not the version.
    const unsubSteer = handleRpc(events, "subagents:rpc:steer", ({ agentId, message }) => {
        if (typeof message !== "string" || message.trim().length === 0)
            throw new Error("Steer message must be a non-empty string");
        assertOwned(agentId);
        if (!manager.steer(agentId, message))
            throw new Error("Agent is not running");
    });
    // Snapshots, for a listener that joined after the lifecycle events it needed
    // had already fired — bound late, or reloaded mid-run. Reads only, so owned
    // agents are included: they carry `parentAgentId` / `workflowId` exactly as
    // on the events, and the caller filters. `assertOwned` guards only the
    // mutations. Detected through `FEATURES` on ping, like steer.
    //
    // Snapshots also say what the events cannot: `notificationPending`, set while
    // a settled agent's completion is still on its way to the parent. An
    // orchestrator that waits for "nothing active" must wait for it too, or the
    // notification starts a parent turn right after it concluded none would
    // (#103). Not on the events: `completed` fires before the notification is
    // queued, so there it would always read false.
    //
    // `settling` is the other half: set while a terminal agent's tree still has
    // a run in flight — a stopped agent whose tool call ignored the abort, or a
    // child still unwinding (#443). Not on the events either: the terminal
    // event fires from inside the settle path.
    const snapshot = (record, now) => {
        const terminal = record.status !== "running" && record.status !== "queued";
        return {
            ...toSubagentInfo(record, now),
            ...(terminal && manager.isSettling(record.id) ? { settling: true } : {}),
            ...(manager.isNotificationPending(record.id) ? { notificationPending: true } : {}),
        };
    };
    const unsubGet = handleRpc(events, "subagents:rpc:get", ({ agentId }) => {
        const record = manager.getRecord(agentId);
        if (record)
            return { agent: snapshot(record) };
        const saved = manager.getSaved(agentId);
        if (!saved)
            throw new Error("Agent not found");
        return { agent: saved };
    });
    const unsubList = handleRpc(events, "subagents:rpc:list", () => {
        const now = Date.now();
        return {
            agents: manager.listAgents().map(record => snapshot(record, now)),
            ...(deps.deliveryPending() ? { deliveryPending: true } : {}),
        };
    });
    // Workflow-run snapshots, for a consumer that missed `workflow_started` or
    // wants the live per-agent detail — pulled rather than pushed, at whatever
    // cadence the consumer wants. A run is top-level, so no ownership guard.
    // `get` carries the per-agent `agents` snapshot; `list` is summaries only.
    const unsubWorkflowGet = handleRpc(events, "subagents:rpc:workflow_get", ({ workflowId }) => {
        const workflow = workflows.get(workflowId);
        if (!workflow)
            throw new Error("Workflow not found");
        return { workflow };
    });
    const unsubWorkflowList = handleRpc(events, "subagents:rpc:workflow_list", () => {
        return { workflows: workflows.list() };
    });
    return {
        unsubPing, unsubSpawn, unsubStop, unsubConsume, unsubSteer, unsubGet, unsubList,
        unsubWorkflowGet, unsubWorkflowList,
    };
}
