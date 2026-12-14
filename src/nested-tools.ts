import type { Model } from "@earendil-works/pi-ai";
import {
  type AgentSession,
  defineTool,
  type ExtensionAPI,
  type ExtensionContext,
  type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { abortable, waitForRecords } from "./abortable.js";
import {
  buildAgentRegistry,
  formatAgentTypeList,
  getAgentConfigIn,
  getAvailableTypesIn,
  getToolDescriptionMode,
  resolveEnabledTypeIn,
  resolveTypeIn,
} from "./agent-types.js";
import { type ControlData, controlData, controlSchema } from "./control-result.js";
import { loadCustomAgents } from "./custom-agents.js";
import type { historyFiles } from "./history.js";
import { isolationParam, resolveAgentInvocationConfig } from "./invocation-config.js";
import { resolveModel } from "./model-resolver.js";
import { checkModelScope } from "./model-scope.js";
import {
  createOutputFilePath,
  getOutputTranscriptDefault,
  streamToOutputFile,
  writeInitialEntry,
} from "./output-file.js";
import { getStatusNote, partialOutputSuffix } from "./status-note.js";
import type {
  AgentConfig,
  AgentInvocation,
  AgentRecord,
  IsolationMode,
  ThinkingLevel,
} from "./types.js";
import { addUsage } from "./usage.js";
import { isWorktreeIsolationEnabled } from "./worktree.js";

/**
 * Hard ceiling on nesting for every branch: main session = 0, its subagents = 1,
 * their children = 2. `0`/`1` disables nesting entirely. Set from
 * `subagents.json` (`maxSubagentDepth`). Read when a subagent session is built,
 * so a change applies to sessions started after it.
 */
let maxSubagentDepth = 2;

export function getMaxSubagentDepth(): number { return maxSubagentDepth; }
export function setMaxSubagentDepth(n: number): void { maxSubagentDepth = Math.max(0, Math.floor(n)); }

const NESTED_TOOL_NAMES = ["Agent", "get_subagent_result", "steer_subagent", "stop_subagent"] as const;

interface NestedSpawnOptions {
  description: string;
  model?: Model<any>;
  maxTurns?: number;
  maxMinutes?: number;
  isolated?: boolean;
  inheritContext?: boolean;
  thinkingLevel?: ThinkingLevel;
  isBackground?: boolean;
  isolation?: IsolationMode;
  invocation?: AgentInvocation;
  signal?: AbortSignal;
  onAssistantUsage?: (usage: { input: number; output: number; cacheWrite: number }) => void;
  onSessionCreated?: (session: AgentSession) => void;
  depth: number;
  parentAgentId: string;
  maxSubagentDepth: number;
  configCwd?: string;
  rootSessionId?: string;
}

export interface NestedAgentManager {
  spawn(
    pi: ExtensionAPI,
    ctx: ExtensionContext,
    type: string,
    prompt: string,
    options: NestedSpawnOptions,
  ): string;
  /** Resolves once the spawned agent is running; rejects on a startup failure. */
  awaitStartup(id: string): Promise<void>;
  spawnAndWait(
    pi: ExtensionAPI,
    ctx: ExtensionContext,
    type: string,
    prompt: string,
    options: Omit<NestedSpawnOptions, "isBackground">,
    /** Fires synchronously after spawn, before the session exists — where the transcript is attached. */
    onSpawned?: (id: string) => void,
  ): Promise<{ id: string; record: AgentRecord }>;
  getRecord(id: string): AgentRecord | undefined;
  listAgents(): AgentRecord[];
  abort(id: string): boolean;
  isSettling?(id: string): boolean;
  resume(id: string, prompt: string, signal?: AbortSignal, options?: { maxTurns?: number; maxMinutes?: number }): Promise<AgentRecord | undefined>;
  /** The children `parentId` owns whose runs have settled. */
  settledChildren(parentId: string): AgentRecord[];
  /** Wait for one of `parentId`'s pending children to settle; false at once when none is pending. */
  waitForChild(parentId: string): Promise<boolean>;
}

export interface NestedToolContext {
  manager: NestedAgentManager;
  pi: ExtensionAPI;
  parentAgentId: string;
  depth: number;
  maxSubagentDepth: number;
  /** "all" = any enabled agent; string[] = only those types. Never empty. */
  allowedSubagents: "all" | string[];
  /** Root used for agent/config discovery; may differ from the agent's working directory. */
  configCwd: string;
  files?: ReturnType<typeof historyFiles>;
}

function textResult(text: string, structuredContent: ControlData | ControlData[], isError = false) {
  return { content: [{ type: "text" as const, text }], isError, details: {}, structuredContent };
}

function controlError(error: string) {
  return textResult(error, { status: "error", error }, true);
}

function ownsRecord(record: AgentRecord | undefined, parentAgentId: string): record is AgentRecord {
  return record?.parentAgentId === parentAgentId;
}

function formatRecord(record: AgentRecord): string {
  if (record.status === "error") {
    return `Agent failed: ${record.error ?? "unknown error"}${partialOutputSuffix(record)}`;
  }
  if (record.status === "queued" || record.status === "running") {
    return `Agent ${record.id} is ${record.status}.`;
  }
  if (record.stopping) return `Agent ${record.id} is stopping.`;
  const text = record.result?.trim() || record.error?.trim() || "No output.";
  const note = getStatusNote(record);
  return note ? `Nested agent${note}.\n\n${text}` : text;
}

/**
 * The turn a parent gets when background children it started have finished
 * and it never read their results: one message per batch, each child under
 * its id and description so the parent can tell them apart.
 */
export function formatChildCompletions(records: readonly AgentRecord[]): string {
  const header = records.length === 1
    ? "A background nested agent you started finished:"
    : `${records.length} background nested agents you started finished:`;
  const blocks = records.map(r => `Agent ${r.id} (${r.description}):\n${formatRecord(r)}`);
  return [header, ...blocks].join("\n\n");
}

/** Build child-safe orchestration tools scoped to one parent agent instance. */
export function createNestedSubagentTools(context: NestedToolContext): ToolDefinition[] {
  // Agents resolve from a registry built for THIS branch's config root (under
  // worktree isolation, the copy). Never via registerAgents — that is
  // process-global state shared with the main session and every other agent.
  const loadRegistry = () => buildAgentRegistry(loadCustomAgents(context.configCwd));
  const allowedTypesIn = (registry: Map<string, AgentConfig>): Set<string> | undefined =>
    context.allowedSubagents === "all"
      ? undefined
      : new Set(context.allowedSubagents.map(name => resolveTypeIn(registry, name) ?? name));
  const availableIn = (registry: Map<string, AgentConfig>): string[] => {
    const allowed = allowedTypesIn(registry);
    return getAvailableTypesIn(registry).filter(name => allowed === undefined || allowed.has(name));
  };

  const registry = loadRegistry();
  const available = availableIn(registry);
  // Same list as the main session's Agent tool (#457); a "custom" description
  // is written for the main session, so it counts as full here.
  const typeList = available.length > 0
    ? formatAgentTypeList(available, name => getAgentConfigIn(registry, name), getToolDescriptionMode() === "compact")
    : "none";

  function report(record: AgentRecord, read = true) {
    const data = controlData(record, read);
    if (record.stopping || (data.partial && context.manager.isSettling?.(record.id))) data.settling = true;
    return data;
  }

  function readRecord(record: AgentRecord, settled = context.manager.settledChildren(context.parentAgentId).includes(record)) {
    // A stopped child can still be unwinding; don't consume its output early.
    const data = report(record);
    if (settled) record.resultConsumed = true;
    const text = (data.settling ? "Still settling.\n" : "") + formatRecord(record);
    return { data, text };
  }

  function inline(record: AgentRecord) {
    const { data, text } = readRecord(record);
    return textResult(`Agent ${record.id}:\n${text}`, data, record.status === "error");
  }

  const agentTool = defineTool({
    name: NESTED_TOOL_NAMES[0],
    label: "Agent",
    promptSnippet: "Start or resume a child agent",
    description: `Start or resume a child agent. Background results arrive before this run ends.\n${typeList}`,
    outputSchema: controlSchema,
    parameters: Type.Object({
      prompt: Type.String({ description: "Task or follow-up." }),
      description: Type.String({ description: "Task label." }),
      subagent_type: Type.String({ description: "Profile name. Ignored on resume." }),
      model: Type.Optional(Type.String({ description: "Exact provider/model or unique shorthand." })),
      thinking: Type.Optional(Type.String({ description: "Thinking level." })),
      max_minutes: Type.Optional(Type.Number({
        description: "Minutes until wrap-up, then one minute until stopped.",
        exclusiveMinimum: 0,
      })),
      run_in_background: Type.Optional(
        Type.Boolean({
          description: "Return an ID instead of waiting for the result. Default false unless pinned.",
        }),
      ),
      resume: Type.Optional(Type.String({ description: "Finished child ID. Resumes inline with the original model and thinking level." })),
      isolated: Type.Optional(Type.Boolean({ description: "Disable extensions and skills." })),
      inherit_context: Type.Optional(Type.Boolean({ description: "Grant access to parent history." })),
      ...isolationParam(isWorktreeIsolationEnabled()),
    }),
    execute: async (_toolCallId, params, signal, _onUpdate, ctx) => {
      if (params.resume) {
        const existing = context.manager.getRecord(params.resume);
        if (!ownsRecord(existing, context.parentAgentId)) {
          return controlError(`Nested agent not found or not owned by this parent: "${params.resume}".`);
        }
        // Frontmatter authoritative, as on the spawn path; the manager falls
        // back to the limit the child was spawned with, then the default.
        const resumed = await context.manager.resume(params.resume, params.prompt, signal, {
          maxTurns: getAgentConfigIn(loadRegistry(), existing.type)?.maxTurns,
          maxMinutes: params.max_minutes,
        });
        return resumed
          ? inline(resumed)
          : controlError(`Failed to resume nested agent "${params.resume}".`);
      }

      if (context.depth >= context.maxSubagentDepth) {
        return controlError(`Nested subagent call blocked (depth=${context.depth}, max=${context.maxSubagentDepth}).`);
      }

      // Reloaded per call so new agent files are picked up without a restart.
      const registry = loadRegistry();
      const rawType = params.subagent_type;
      // Strict resolve, never the fallback policy: a project-level
      // `fallbackSubagent` must not hand a nested caller an agent its allowlist
      // never named. The list stays allowlist-filtered so a typo can't enumerate
      // agents this parent may not reach.
      const resolvedType = resolveEnabledTypeIn(registry, rawType);
      if (resolvedType === undefined) {
        return controlError(`Unknown or disabled nested agent type: "${rawType}". Allowed: ${availableIn(registry).join(", ") || "none"}.`);
      }
      const allowed = allowedTypesIn(registry);
      if (allowed !== undefined && !allowed.has(resolvedType)) {
        return controlError(`Nested agent type "${resolvedType}" is not allowed for this parent. Allowed: ${[...allowed].join(", ")}.`);
      }

      const config = getAgentConfigIn(registry, resolvedType);
      // Foreground regardless of `backgroundByDefault` — see the reasoning on
      // ResolveOptions. An explicit `true` here still opts in.
      const invocation = resolveAgentInvocationConfig(config, params, {
        worktreeAllowed: isWorktreeIsolationEnabled(),
        defaultRunInBackground: false,
      });
      let model = ctx.model;
      if (invocation.modelInput !== undefined) {
        const resolvedModel = resolveModel(invocation.modelInput, ctx.modelRegistry);
        if (typeof resolvedModel === "string") return controlError(resolvedModel);
        model = resolvedModel;
      }

      // Same scopeModels policy as the top-level Agent tool — a nested spawn
      // must not escape the allowlist. A "warn" verdict proceeds silently:
      // child sessions have no UI surface to toast to.
      const scopeVerdict = checkModelScope({
        model,
        cwd: context.configCwd,
        modelRegistry: ctx.modelRegistry,
        callerSupplied: invocation.modelFromParams,
        agentLabel: config?.displayName ?? resolvedType,
        modelInput: invocation.modelInput,
      });
      if (scopeVerdict.kind === "error") return controlError(scopeVerdict.message);

      // The whole branch shares the root session's transcript directory; read it
      // off the owning parent rather than this child session's own id.
      const rootSessionId = context.manager.getRecord(context.parentAgentId)?.rootSessionId;
      const childDepth = context.depth + 1;
      const options: NestedSpawnOptions = {
        description: params.description,
        model,
        maxTurns: invocation.maxTurns,
        maxMinutes: invocation.maxMinutes,
        isolated: invocation.isolated,
        inheritContext: invocation.inheritContext,
        thinkingLevel: invocation.thinking,
        isolation: invocation.isolation,
        invocation: {
          thinking: invocation.thinking,
          maxTurns: invocation.maxTurns,
          maxMinutes: invocation.maxMinutes,
          isolated: invocation.isolated,
          inheritContext: invocation.inheritContext,
          runInBackground: invocation.runInBackground,
          isolation: invocation.isolation,
        },
        // Nested children are hidden from every reporting surface, so their spend
        // would otherwise be unattributable. Fold it into every ancestor's record:
        // the top-level one appears in lifecycle events, completion notifications,
        // and `/agents`, and those all read `lifetimeUsage`. The whole chain is
        // walked, not just the immediate parent — a spawn callback only fires for
        // that child's OWN turns, so stopping at one level would hide a
        // great-grandchild from the only record anyone can see. (The live
        // widget/fleet counters read their own per-agent activity tracker, which
        // still sees only the top-level agent's own turns.)
        onAssistantUsage: (usage) => {
          for (let id: string | undefined = context.parentAgentId; id !== undefined; ) {
            const ancestor = context.manager.getRecord(id);
            if (!ancestor) break;
            addUsage(ancestor.lifetimeUsage, usage);
            id = ancestor.parentAgentId;
          }
        },
        depth: childDepth,
        parentAgentId: context.parentAgentId,
        maxSubagentDepth: context.maxSubagentDepth,
        configCwd: context.configCwd,
        rootSessionId,
      };

      // Transcript wiring, same gate as the top-level path: the child's
      // `output_transcript` frontmatter wins, else the project default. Without
      // it a nested run leaves no artifact but the string it returned — the
      // parent's own transcript records the call and the answer, never the tool
      // calls in between, which is exactly what a misbehaving child needs to
      // explain itself. Filed under the ROOT session and this branch's config
      // root, so a nested transcript lands in the same `tasks/` directory as its
      // ancestors' rather than in a directory of its own.
      const transcriptSessionId =
        rootSessionId !== undefined && (config?.outputTranscript ?? getOutputTranscriptDefault())
          ? rootSessionId
          : undefined;
      let childId: string | undefined;
      const attachTranscript = (id: string): void => {
        childId = id;
        if (transcriptSessionId === undefined) return;
        const rec = context.manager.getRecord(id);
        if (!rec) return;
        rec.outputFile = createOutputFilePath(context.configCwd, id, transcriptSessionId);
        writeInitialEntry(rec.outputFile, id, params.prompt, ctx.cwd);
      };
      options.onSessionCreated = (session) => {
        const rec = childId === undefined ? undefined : context.manager.getRecord(childId);
        if (rec?.outputFile && childId !== undefined) {
          rec.outputCleanup = streamToOutputFile(session, rec.outputFile, childId, ctx.cwd);
        }
      };

      // `ctx` is forwarded to the manager unmodified, never captured at tool-build
      // time: each AgentSession builds its own ExtensionRunner from that session's
      // cwd/sessionManager/modelRegistry, so this is the CHILD's context. Capturing
      // one earlier would silently give a grandchild the wrong worktree base, the
      // wrong conversation under inherit_context, and the wrong inherited model.
      //
      // spawn() throws on strict worktree-isolation failure and cwd validation —
      // report it as a tool error, like the top-level Agent tool does, instead of
      // letting it escape into the child's turn.
      try {
        if (invocation.runInBackground) {
          const id = context.manager.spawn(context.pi, ctx, resolvedType, params.prompt, {
            ...options,
            isBackground: true,
          });
          // Synchronous, before the event loop yields — onSessionCreated fires
          // asynchronously inside runAgent, so the file is attached in time.
          attachTranscript(id);
          // Worktree isolation starts the agent asynchronously; surface its
          // failure as a tool error, like the synchronous throw used to.
          await context.manager.awaitStartup(id);
          const record = context.manager.getRecord(id);
          const data = record ? report(record, false) : { id, status: "started" };
          return textResult(`Agent ${id}: ${data.status}.`, data);
        }

        const { record } = await context.manager.spawnAndWait(
          context.pi,
          ctx,
          resolvedType,
          params.prompt,
          { ...options, signal },
          attachTranscript,
        );
        return inline(record);
      } catch (err) {
        return controlError(err instanceof Error ? err.message : String(err));
      }
    },
  });

  const resultTool = defineTool({
    name: NESTED_TOOL_NAMES[1],
    label: "Get Nested Agent Result",
    promptSnippet: "List your child agents, read results, or wait for any or all",
    description: "Read child results by ID. Omit IDs to list children. Reading a finished result consumes its notification.",
    outputSchema: Type.Union([controlSchema, Type.Array(controlSchema)]),
    parameters: Type.Object({
      agent_id: Type.Optional(Type.Union([Type.String(), Type.Array(Type.String(), { minItems: 1 })])),
      wait: Type.Optional(Type.Union([Type.Boolean(), Type.Literal("all"), Type.Literal("any")], {
        description: "true or 'all': wait for all. 'any': wait for an unread result.",
      })),
      timeout_ms: Type.Optional(Type.Integer({
        description: "Wait limit in milliseconds; children keep running.",
        minimum: 0,
        maximum: 3_600_000,
      })),
    }),
    execute: async (_toolCallId, params, signal) => {
      if (params.agent_id === undefined) {
        const owned = context.manager.listAgents().filter(r => ownsRecord(r, context.parentAgentId));
        return textResult(owned.length === 0
          ? "No nested agents."
          : owned.map(r => `- ${r.id} · ${r.type} · ${r.status} · ${r.description}`).join("\n"), owned.map(r => report(r, false)));
      }
      const refs = typeof params.agent_id === "string" ? [params.agent_id] : [...new Set(params.agent_id)];
      const entries = refs.map(ref => {
        const record = context.manager.getRecord(ref);
        return { ref, record: ownsRecord(record, context.parentAgentId) ? record : undefined };
      });
      // Wait if requested. Cancellation (e.g. the parent's tool call is
      // aborted) and the timeout stop only this wait; the nested children keep
      // running and stay unconsumed. `any` is met by a finished result not
      // read yet, so a repeated call moves on to the next child.
      // A terminal status can precede worktree cleanup and final result delivery.
      let settled = new Set(context.manager.settledChildren(context.parentAgentId));
      const unsettled = (r: AgentRecord) => r.status === "queued" || r.status === "running" || r.stopping || (r.promise && !settled.has(r));
      const mode = params.wait === "any" ? "any" : "all";
      const unread = entries.some(e => e.record && !unsettled(e.record) && !e.record.resultConsumed);
      let timedOut = false;
      if (params.wait && !(mode === "any" && unread)) {
        timedOut = await waitForRecords(
          entries.flatMap(({ record }) => record && unsettled(record) ? [{ record, startup: () => context.manager.awaitStartup(record.id) }] : []),
          mode, signal, params.timeout_ms, 250,
        );
        settled = new Set(context.manager.settledChildren(context.parentAgentId));
      }
      const reports = entries.map(({ ref, record }) => {
        if (!record) {
          const text = `Nested agent not found or not owned by this parent: "${ref}".`;
          return { text, data: { id: ref, status: "error", error: text } };
        }
        // A repeated 'any' call suppresses earlier results on both surfaces.
        if (params.wait === "any" && record.resultConsumed) return {
          text: `Agent ${record.id} (${record.description}): result already read.`,
          data: { ...report(record, false), alreadyRead: true },
        };
        const { data, text } = readRecord(record, settled.has(record));
        if (timedOut && unsettled(record)) data.timedOut = true;
        const prefix = entries.length === 1 ? "" : `Agent ${record.id} (${record.description}):\n`;
        return { data, text: prefix + (data.timedOut ? "Wait timed out. " : "") + text };
      });
      const failed = entries.every(({ record }) => !record || record.status === "error");
      const data = Array.isArray(params.agent_id) ? reports.map(r => r.data) : reports[0].data;
      return textResult(reports.map(r => r.text).join("\n\n---\n\n"), data, failed);
    },
  });

  const steerTool = defineTool({
    name: NESTED_TOOL_NAMES[2],
    label: "Steer Nested Agent",
    outputSchema: Type.Pick(controlSchema, ["id", "status", "error"]),
    promptSnippet: "Redirect a running child agent without stopping it",
    description: "Send guidance to a running nested agent owned by this parent.",
    parameters: Type.Object({
      agent_id: Type.String(),
      message: Type.String(),
    }),
    execute: async (_toolCallId, params) => {
      const record = context.manager.getRecord(params.agent_id);
      if (!ownsRecord(record, context.parentAgentId) || record.status !== "running") {
        return controlError(`Running nested agent not found or not owned by this parent: "${params.agent_id}".`);
      }
      // Session not ready yet — queue the steer. The manager flushes pending
      // steers when the session is created (same contract as the top-level tool).
      if (!record.session) {
        if (!record.pendingSteers) record.pendingSteers = [];
        record.pendingSteers.push(params.message);
        return textResult(`Steering message queued for nested agent ${params.agent_id}.`, { id: record.id, status: "queued" });
      }
      try {
        await record.session.steer(params.message);
      } catch (err) {
        return controlError(`Failed to steer nested agent: ${err instanceof Error ? err.message : String(err)}`);
      }
      return textResult(`Steering message sent to nested agent ${params.agent_id}.`, { id: record.id, status: "sent" });
    },
  });

  const stopTool = defineTool({
    name: NESTED_TOOL_NAMES[3],
    label: "Stop Nested Agent",
    outputSchema: controlSchema,
    promptSnippet: "Stop a running or queued child agent and return its partial output",
    description: "Cancel a child and its descendants. Returns available partial output.",
    parameters: Type.Object({
      agent_id: Type.String(),
    }),
    execute: async (_toolCallId, params, signal) => {
      const record = context.manager.getRecord(params.agent_id);
      if (!ownsRecord(record, context.parentAgentId) || (record.status !== "running" && record.status !== "queued")) {
        return controlError(`Running nested agent not found or not owned by this parent: "${params.agent_id}".`);
      }
      record.stoppedByCaller = true;
      context.manager.abort(record.id);
      await abortable(context.manager.awaitStartup(record.id).catch(() => {}), signal);
      if (record.promise) await abortable(record.promise, signal);
      const { data, text } = readRecord(record);
      return textResult(text, data);
    },
  });

  const tools: ToolDefinition[] = [agentTool, resultTool, steerTool, stopTool];
  if (context.files) {
    tools.push(context.files.subagentTool(id => {
      const record = context.manager.getRecord(id);
      return ownsRecord(record, context.parentAgentId) ? record.session?.sessionManager : undefined;
    }, true));
  }
  return tools;
}
