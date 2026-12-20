import { legacyExcludes } from './exclusions.ts';
import { CACHE_WARMING_MINIMUM_EXPECTED_SAVINGS, registerSessionResourceCleanup } from '@earendil-works/pi-ai';
import {
  DEFAULT_MAX_BYTES,
  defineTool,
  type ExtensionAPI,
  type ExtensionContext,
  type ToolDefinition,
} from '@earendil-works/pi-coding-agent';
import { Type } from 'typebox';
import { snapshots } from './snapshots.cjs';
import { Inbox, cancelTree, subtree } from './mail.ts';
import { delivery } from './delivery.ts';
import { wait, type Target } from './wait.ts';
import type { Lineage } from './children.ts';
import type { Agents } from '../agents/agents.ts';
import { processCard } from './cards.ts';
import { transcriptCard } from './activity.ts';

type Jobs = {
  expectsNotice(): boolean;
  target(id: string, who: Lineage): Target | undefined;
  rows(who: Lineage): Iterable<object>;
  navigate(path: Set<string>): Promise<void>;
  install(pi: ExtensionAPI, who: () => Lineage): void;
};
const id = Type.String({ minLength: 1 });
const strict = { additionalProperties: false };
const ok = Type.Object({ id });
function result<T extends object>(structuredContent: T) {
  const text = JSON.stringify(structuredContent);
  return { content: [{ type: 'text' as const, text }], details: {}, structuredContent: JSON.parse(text) };
}
function reply(r: Awaited<ReturnType<typeof wait>>) {
  const results = r.results;
  if (!results || results.length < 2) return result(r);
  // Code Mode receives the complete structured selection. Don't concatenate a
  // hundred logs into the next model request just to report which ones ended.
  let bytes = 0;
  for (const row of results) {
    bytes += Buffer.byteLength(JSON.stringify(row)) + 1;
    if (bytes <= DEFAULT_MAX_BYTES - 64) continue;
    const states = results.map(row => {
      const { id, state, reason, exitCode, invocation } = row as Record<string, unknown>;
      return { id, state, reason, exitCode, invocation };
    });
    const short = { event: r.event, results: states, truncated: true };
    const text =
      Buffer.byteLength(JSON.stringify(short)) <= DEFAULT_MAX_BYTES
        ? short
        : { event: r.event, count: results.length, truncated: true, details: 'Results exceed the message size limit.' };
    return { ...result(text), structuredContent: JSON.parse(JSON.stringify(r)) };
  }
  return result(r);
}

// Managers own the records. The shared tools only resolve a target at the
// instant of a call; no combined registry or per-turn roster to synchronize.
export class Processes {
  readonly ctx: ExtensionContext;
  readonly root: Lineage;
  readonly moves = new Set<() => void>();
  readonly files = snapshots('processes');
  readonly delivery: ReturnType<typeof delivery>;
  agents?: Agents;
  jobs?: Jobs;
  private starting?: string | null;
  private outer?: { entry: string; calls: Set<string> };
  private sessionName?: string;
  private createdAt?: number;
  private closed = false;

  constructor(pi: ExtensionAPI, ctx: ExtensionContext) {
    this.ctx = ctx;
    const sm = ctx.sessionManager;
    const id = sm.getSessionId();
    this.root = { id, depth: 0, anchor: null, box: new Inbox(), allowedSubagents: 'all' };
    this.sessionName = sm.getSessionName?.();
    const time = sm.getHeader?.()?.timestamp;
    if (time) this.createdAt = Date.parse(time);
    this.delivery = delivery(pi, () => this.root.box, {
      ctx,
      moved: () => this.moved(),
      drain: () => this.agents?.drain() ?? Promise.resolve(),
    });
    for (const tool of this.tools(() => this.root, this.files)) if (!legacyExcludes.has(tool.name)) pi.registerTool(tool);
    // A completion addressed to the idle main session can start its next turn.
    // Use Pi's active-run savings test only when its idle policy would stop.
    pi.on('cache_warming_decision', e => {
      if (e.action !== 'stop' || e.continuationProbability === 1 || this.closed || this.moved()) return;
      if (e.missCost - e.warmCost >= CACHE_WARMING_MINIMUM_EXPECTED_SAVINGS &&
          (this.agents?.expectsNotice() || this.jobs?.expectsNotice())) return { action: 'warm' };
    });
    // Record the enclosing request before tools can append acceptance records.
    pi.on('tool_call', (e, c) => {
      if (e.parentToolCallId || this.outer?.calls.has(e.toolCallId)) return;
      const leaf = c.sessionManager.getLeafEntry();
      if (leaf?.type === 'message' && leaf.message.role === 'assistant') {
        this.outer = {
          entry: leaf.id,
          calls: new Set(leaf.message.content.flatMap(b => (b.type === 'toolCall' ? [b.id] : []))),
        };
      }
    });
    pi.on('session_before_tree', ({ preparation }) => {
      this.starting = preparation.oldLeafId;
    });
    pi.on('session_tree', async (_, next) => {
      this.starting = undefined;
      this.outer = undefined;
      const entries = next.sessionManager.getBranch();
      const path = new Set(entries.map(e => e.id));
      const history = this.agents?.restore(next, entries, path);
      const cleanup = this.jobs?.navigate(path);
      // A letter can outlive the sender's live record in any inbox, including
      // a program that was launched before the branches diverged.
      for (const line of subtree(this.root)) {
        if (line.box) for (const { source } of line.box.queued) source.away = !!source.anchor && !path.has(source.anchor);
      }
      for (const check of this.moves) check();
      this.delivery.schedule();
      await Promise.all([cleanup, history, this.files.reset()]);
    });
    pi.on('agent_end', () => {
      this.outer = undefined;
      return this.files.reset();
    });
    const release = registerSessionResourceCleanup(owner => {
      if (owner === undefined || owner === id) void close().catch(console.error);
    });
    const close = async () => {
      if (this.closed) return;
      this.closed = true;
      release();
      this.delivery.reset();
      this.root.box?.close();
      for (const check of this.moves) check();
      await this.files.reset();
    };
    pi.on('session_shutdown', close);
  }
  // Pi moves the leaf before awaiting session_tree handlers in order. A veto
  // leaves the old leaf on the path and emits no session_tree at all.
  moved() {
    if (this.starting === undefined) return false;
    const sm = this.ctx.sessionManager;
    let id = sm.getLeafId();
    while (id && id !== this.starting) id = sm.getEntry(id)?.parentId ?? null;
    if (id !== this.starting) return true;
    if (this.ctx.isIdle() || this.ctx.signal) this.starting = undefined;
    return false;
  }
  position(call: string) {
    const outer = this.outer;
    return outer && (outer.calls.has(call) || outer.calls.has(call.split('/')[0]))
      ? outer.entry
      : (this.ctx.sessionManager.getLeafId?.() ?? null);
  }
  check(who: Lineage) {
    if (this.closed || !who || who.done || who.cancelled || who.away || this.moved())
      throw Error('Process is no longer active on this branch.');
    return who;
  }
  private session() {
    const { ctx } = this;
    return {
      id: this.root.id,
      parentId: null,
      name: this.sessionName,
      kind: 'session',
      createdAt: this.createdAt,
      state: ctx.isIdle?.() ? 'idle' : 'working',
      accepts: 'message',
      model: ctx.model && `${ctx.model.provider}/${ctx.model.id}`,
      thinking: ctx.thinkingLevel,
    };
  }
  lookup(id: string, who: Lineage): Target | undefined {
    return id === this.root.id
      ? { line: this.root, controlled: false, view: () => this.session() }
      : (this.jobs?.target(id, who) ?? this.agents?.target(id, who));
  }
  *rows(who: Lineage) {
    yield this.session();
    if (this.agents) yield* this.agents.rows(who);
    if (this.jobs) yield* this.jobs.rows(who);
  }
  tools(current: () => Lineage, files: Pick<typeof this.files, 'write'>): ToolDefinition[] {
    const hub = this;
    const caller = () => hub.check(current());
    return [
      defineTool({
        ...transcriptCard('Processes'),
        name: 'processes',
        label: 'Processes',
        description:
          'List live peers and work you control on this branch. Returns your ID (self), a read-only JSONL path and row count. Each row, including yours, has id, parentId, state and accepts ("message", "stdin" or false). Controlled work includes results, log paths and usage where available. ownUsage excludes delegates; usage includes them. File expires at run end.',
        parameters: Type.Object({}, strict),
        outputSchema: Type.Object({ self: id, path: id, count: Type.Integer() }),
        annotations: { readOnlyHint: true },
        async execute(_, _args, signal) {
          const who = caller();
          const file = await files.write(hub.rows(who), signal);
          return result({ self: who.id, ...file });
        },
      }),
      defineTool({
        ...processCard('send'),
        name: 'send',
        label: 'Send',
        description:
          'Deliver input to a live process. Returns { id } on acceptance, not a reply. Messages can wake the idle main session.',
        parameters: Type.Object({
          to: Type.String({ minLength: 1, description: 'ID of a process accepting messages or stdin.' }),
          input: Type.Union([Type.String(), Type.Null()], {
            description: 'Message text. For stdin, literal UTF-8 text without an added newline, or null for EOF.',
          }),
        }, strict),
        outputSchema: ok,
        async execute(_, { to, input }, signal) {
          signal?.throwIfAborted();
          const who = caller(),
            target = hub.lookup(to, who);
          if (!target) throw Error(`Unknown process: ${to}`);
          const { line } = target;
          if (!line || line.done || line.away || line.cancelled) throw Error(`Process closed: ${to}`);
          if (target.write) await target.write(input, signal);
          else if (input === null) throw Error('EOF requires an open Bash input pipe.');
          else if (line.box) line.box.post(who, { input });
          else throw Error(`Process does not accept messages: ${to}`);
          return result({ id: to });
        },
      }),
      defineTool({
        ...processCard('wait'),
        name: 'wait',
        label: 'Wait',
        description:
          'Receive one message or completion notice (any sender by default), or collect results for work you control. Does not wait for user input. ' +
          'Messages are consumed once. Truncated notices may omit results. Results remain available after collection, which withdraws pending notices. ' +
          'Returns event "ready", "timeout" or "closed" (no further reply), with message or results. Ready does not imply success. ' +
          'Each result has a state. Answers use result or error. Execution details include reason, exitCode, output (tail) and outputFile (full log path) where applicable.',
        parameters: Type.Object(
          {
            messageFrom: Type.Optional(
              Type.String({
                minLength: 1,
                description: 'One message or notice from this ID. Mutually exclusive with completionOf.',
              })
            ),
            completionOf: Type.Optional(
              Type.Union([id, Type.Array(id, { minItems: 1 })], {
                description: 'Process ID or IDs. Messages do not interrupt this wait. Results follow request order, including unfinished work on timeout or with mode "any".',
              })
            ),
            mode: Type.Optional(
              Type.Union([Type.Literal('all'), Type.Literal('any')], {
                description: 'For completionOf. Default all. Already finished tasks count immediately.',
              })
            ),
            timeout_ms: Type.Optional(
              Type.Integer({
                minimum: 0,
                maximum: Number.MAX_SAFE_INTEGER,
                description: 'Zero checks immediately. Omit for no deadline. Timeout leaves work running.',
              })
            ),
          },
          strict
        ),
        outputSchema: Type.Object({
          event: Type.String(),
          message: Type.Optional(
            Type.Object({
              from: id,
              invocation: Type.Optional(Type.Integer()),
              input: Type.Optional(Type.String()),
              completion: Type.Optional(Type.Object({})),
            })
          ),
          results: Type.Optional(
            Type.Array(
              Type.Object({
                id,
                state: Type.String(),
                kind: Type.String(),
                invocation: Type.Optional(Type.Integer()),
                result: Type.Optional(Type.String()),
                error: Type.Optional(Type.String()),
                reason: Type.Optional(Type.String()),
                output: Type.Optional(Type.String()),
                outputFile: Type.Optional(Type.String()),
                exitCode: Type.Optional(Type.Union([Type.Integer(), Type.Null()])),
                truncated: Type.Optional(Type.Boolean()),
                outputIncomplete: Type.Optional(Type.Boolean()),
              })
            )
          ),
        }),
        async execute(_, args, signal) {
          const who = caller();
          return reply(await wait(who, args, id => hub.lookup(id, who), hub.moves, signal));
        },
      }),
      defineTool({
        ...processCard('stop'),
        name: 'stop',
        label: 'Stop',
        description:
          'Cancel work you control and its descendants. For finished work, withdraw only its pending completion notice.',
        parameters: Type.Object({ id: Type.String({ minLength: 1, description: 'Process ID.' }) }, strict),
        outputSchema: ok,
        async execute(_, { id }, signal) {
          signal?.throwIfAborted();
          const target = hub.lookup(id, caller());
          if (!target?.controlled) throw Error(`Unknown or uncontrolled process: ${id}`);
          if (target.line) cancelTree(target.line);
          return result({ id });
        },
      }),
    ];
  }
}

// Extensions may be separately installed, reloaded or loaded in either order.
// A Pi event bus can also be shared by multiple SDK sessions.
export function join(pi: ExtensionAPI, ctx: ExtensionContext) {
  const key = 'bitter-pi:processes';
  const manager = ctx.sessionManager;
  let found: Processes | undefined;
  pi.events.emit(key, {
    manager,
    accept(hub: Processes) {
      found = hub;
    },
  });
  if (found) return found;
  const hub = new Processes(pi, ctx);
  const off = pi.events.on(key, data => {
    const request = data as { manager: unknown; accept(hub: Processes): void };
    if (request.manager === manager) request.accept(hub);
  });
  pi.on('session_shutdown', () => {
    off?.();
  });
  return hub;
}
