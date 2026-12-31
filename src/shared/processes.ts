import { CACHE_WARMING_MINIMUM_EXPECTED_SAVINGS, type JsonObject } from '@earendil-works/pi-ai';
import {
  DEFAULT_MAX_BYTES,
  defineTool,
  type ExtensionAPI,
  type ExtensionContext,
  type SessionEntry,
  type ToolDefinition,
} from '@earendil-works/pi-coding-agent';
import { Type } from 'typebox';
import { ours } from './loadout.ts';
import { address } from './address.ts';
import { ancestors } from './branch.ts';
import { snapshots } from './snapshots.ts';
import { Inbox, cancelTree, subtree } from './mail.ts';
import { delivery } from './delivery.ts';
import { notify } from './notify.ts';
import { onDispose } from './session-close.ts';
import { wait, type Target } from './wait.ts';
import type { Lineage } from './children.ts';
import type { Work } from './meter.ts';
import type { Agents } from '../agents/agents.ts';
import { processCard } from './cards.ts';
import { transcriptCard } from './activity.ts';

type Jobs = {
  readonly live: number;
  close(): Promise<void>;
  expectsNotice(): boolean;
  target(id: string, who: Lineage): Target | undefined;
  rows(who: Lineage): Iterable<object>;
  anchors(): Iterable<string>;
  navigate(path: Set<string>): Promise<void>;
  install(pi: ExtensionAPI, who: () => Lineage): void;
};
const id = Type.String({ minLength: 1 });
const strict = { additionalProperties: false };
const ok = Type.Object({ id });
const outcome = {
  runningChildren: Type.Optional(Type.Integer()),
  pendingMessages: Type.Optional(Type.Integer()),
  state: Type.String(),
  result: Type.Optional(Type.String()),
  earlierAnswers: Type.Optional(Type.Array(Type.String())),
  limit: Type.Optional(Type.Literal('time')),
  error: Type.Optional(Type.String()),
  reason: Type.Optional(Type.String()),
  stopReason: Type.Optional(Type.String()),
  output: Type.Optional(Type.String()),
  outputFile: Type.Optional(Type.String()),
  outputFileError: Type.Optional(Type.String()),
  signal: Type.Optional(Type.Union([Type.String(), Type.Null()])),
  exitCode: Type.Optional(Type.Union([Type.Integer(), Type.Null()])),
  truncated: Type.Optional(Type.Boolean()),
  outputIncomplete: Type.Optional(Type.Boolean()),
};
function nameOf(target?: Target) {
  return (target?.view(false) as { name?: string } | undefined)?.name;
}
function result<T extends object>(structuredContent: T, name?: string) {
  const text = JSON.stringify(structuredContent);
  return { content: [{ type: 'text' as const, text }], details: name ? { name } : {}, structuredContent: JSON.parse(text) };
}
// Views contain optional fields and nested usage records. Keep JSON's
// normalization and isolation without copying immutable log/result strings.
function detached(row: object) {
  const copy: JsonObject = {};
  for (const [key, value] of Object.entries(row)) {
    if (typeof value === 'string' || typeof value === 'boolean') copy[key] = value;
    else {
      const json = JSON.stringify(value);
      if (json !== undefined) copy[key] = JSON.parse(json);
    }
  }
  return copy;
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
      const { id, state, reason, stopReason, exitCode, invocation, settling, completedAt, runningChildren, pendingMessages } = row as Record<string, unknown>;
      return { id, state, reason, stopReason, exitCode, invocation, runningChildren, pendingMessages, settling, completedAt: settling ? completedAt : undefined };
    });
    const { event } = r;
    let text = JSON.stringify({ event, results: states, truncated: true });
    if (Buffer.byteLength(text) > DEFAULT_MAX_BYTES)
      text = JSON.stringify({ event, count: results.length, truncated: true, details: 'Results exceed the message size limit.' });
    const structuredContent = { event, results: results.map(detached) };
    return { content: [{ type: 'text' as const, text }], details: {}, structuredContent };
  }
  return result(r);
}

function* newest(entries: SessionEntry[]) {
  for (let i = entries.length - 1; i >= 0; i--) yield entries[i];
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
  // Mail can outlive the sender or a resume under a different name.
  private readonly senders = new WeakMap<Lineage, string>();
  private starting?: string | null;
  private checked?: { leaf: string | null; moved: boolean };
  private outer?: { entry: string; calls: Set<string>; nested?: Set<string> };
  private createdAt?: number;
  closed = false;
  disposed = false;
  private readonly socket?: string;

  constructor(pi: ExtensionAPI, ctx: ExtensionContext, externalInbox = true) {
    this.ctx = ctx;
    const sm = ctx.sessionManager;
    const id = sm.getSessionId();
    this.root = { id, depth: 0, anchor: null, box: new Inbox(), allowedSubagents: 'all' };
    const time = sm.getHeader()?.timestamp;
    if (time) this.createdAt = Date.parse(time);
    this.delivery = delivery(pi, () => this.root.box, {
      ctx,
      senders: this.senders,
      moved: () => this.moved(),
      drain: signal => this.agents?.drain(signal) ?? Promise.resolve(),
    });
    const listener = !externalInbox ? undefined : address((from, input) => {
      this.root.box!.post({ id: from, depth: 0, anchor: sm.getLeafId() }, { input });
    }, error => notify(ctx, `Other programs may not be able to send messages to this session: ${error}`));
    this.socket = listener?.path;
    for (const tool of this.tools(() => this.root, this.files)) pi.registerTool(tool);
    // A completion addressed to the idle main session can start its next turn.
    // Use Pi's active-run savings test only when its idle policy would stop.
    pi.on('cache_warming_decision', e => {
      if (e.action !== 'stop' || e.continuationProbability === 1 || this.closed || this.moved()) return;
      if (e.missCost - e.warmCost >= CACHE_WARMING_MINIMUM_EXPECTED_SAVINGS &&
          (this.agents?.expectsNotice() || this.jobs?.expectsNotice())) return { action: 'warm' };
    });
    // Providers can reuse call IDs on later turns of one run.
    pi.on('turn_start', () => { this.outer = undefined; });
    // Pin the request before validation: a missing or invalid first tool can
    // append a result without ever emitting tool_call.
    pi.on('tool_execution_start', (e, c) => {
      if (e.parentToolCallId !== undefined) {
        const outer = this.outer;
        if (outer && (outer.calls.has(e.parentToolCallId) || outer.nested?.has(e.parentToolCallId)))
          (outer.nested ??= new Set()).add(e.toolCallId);
        return;
      }
      if (this.outer?.calls.has(e.toolCallId)) return;
      const leaf = c.sessionManager.getLeafEntry();
      if (leaf?.type === 'message' && leaf.message.role === 'assistant') {
        this.outer = {
          entry: leaf.id,
          calls: new Set(leaf.message.content.flatMap(b => (b.type === 'toolCall' ? [b.id] : []))),
        };
      }
    });
    pi.on('tool_execution_end', e => {
      if (e.parentToolCallId !== undefined) this.outer?.nested?.delete(e.toolCallId);
    });
    pi.on('session_before_tree', ({ preparation }) => {
      this.starting = preparation.oldLeafId;
      this.checked = undefined;
    });
    pi.on('session_tree', async (_, next) => {
      this.starting = undefined;
      this.checked = undefined;
      this.outer = undefined;
      // Agents need the ordered branch for replay. Jobs alone can stop at
      // the oldest anchor. Never retain an index of the entire conversation.
      const entries = this.agents && next.sessionManager.getBranch();
      const path = this.branchAnchors(next, entries);
      const history = this.agents?.restore(next, entries, path);
      const cleanup = this.jobs?.navigate(path);
      // A letter can outlive the sender's live record in any inbox, including
      // a program that was launched before the branches diverged.
      for (const line of subtree(this.root)) line.box?.navigate(path);
      for (const check of this.moves) check();
      this.root.box?.refresh();
      this.delivery.schedule();
      await Promise.all([cleanup, history, this.files.reset()]);
    });
    pi.on('agent_end', () => { this.outer = undefined; });
    pi.on('agent_settled', () => this.files.reset());
    const offWork = this.provideWork(pi, ctx, () => this.root);
    const release = onDispose(pi, id, () => {
      // An end observer can dispose Pi during shutdown. Only direct disposal
      // disconnects bound agent waits instead of draining them.
      this.disposed = true;
      if (this.closed) return;
      this.root.done = true;
      void close().catch(console.error);
    });
    const cleanup = async () => {
      offWork?.();
      listener?.close();
      this.delivery.reset();
      this.root.box?.close();
      for (const check of this.moves) check();
      // Pi runs shutdown listeners serially. Stop both controllers and join
      // their independent cleanup concurrently, regardless of load order.
      const joined = await Promise.allSettled([this.agents?.close?.(), this.jobs?.close?.(), this.files.reset()]);
      this.disposed = true;
      release();
      const failures = joined.flatMap(r => r.status === 'rejected' ? [r.reason] : []);
      if (failures.length === 1) throw failures[0];
      // Pi forwards the message, not AggregateError.errors, to onError.
      if (failures.length) throw new AggregateError(failures, failures.map(String).join('; '));
    };
    const joining = Promise.withResolvers<void>();
    const close = () => {
      if (!this.closed) {
        this.closed = true;
        joining.resolve(cleanup());
      }
      return joining.promise;
    };
    pi.on('session_shutdown', close);
  }
  provideWork(pi: ExtensionAPI, ctx: ExtensionContext, current: () => Lineage) {
    const read: Work = () => {
      const self = current();
      if (this.closed || self.away || self.done || self.cancelled || this.moved()) return;
      const { agents = 0, queued = 0 } = this.agents?.counts(self) ?? {};
      return { jobs: this.jobs?.live ?? 0, agents, queued };
    };
    return pi.events.on('bitter-pi:processes:work', data => {
      const request = data as { manager?: unknown; accept?: unknown } | undefined;
      if (request?.manager === ctx.sessionManager && typeof request.accept === 'function') request.accept(read);
    });
  }
  private branchAnchors(ctx: ExtensionContext, entries?: SessionEntry[]) {
    const needed = new Set(this.agents?.anchors());
    for (const id of this.jobs?.anchors() ?? []) needed.add(id);
    for (const line of subtree(this.root)) {
      if (line.box) for (const { source } of line.box.queued) if (source.anchor) needed.add(source.anchor);
    }
    const path = new Set<string>();
    if (!needed.size) return path;
    for (const { id } of entries ? newest(entries) : ancestors(ctx.sessionManager)) {
      if (needed.has(id)) path.add(id);
      if (path.size === needed.size) break;
    }
    return path;
  }
  // Pi moves the leaf before awaiting session_tree handlers in order. A veto
  // leaves the old leaf on the path and emits no session_tree at all.
  moved() {
    if (this.starting === undefined) return false;
    const sm = this.ctx.sessionManager;
    const leaf = sm.getLeafId();
    // Parent links are immutable. Recheck idle/veto state, not the same
    // path for every completion while earlier navigation handlers run.
    if (!this.checked || this.checked.leaf !== leaf) {
      let id = leaf;
      while (id && id !== this.starting) id = sm.getEntry(id)?.parentId ?? null;
      this.checked = { leaf, moved: id !== this.starting };
    }
    if (this.checked.moved) return true;
    if (this.ctx.isIdle() || this.ctx.signal) this.starting = undefined;
    return false;
  }
  position(call: string) {
    const outer = this.outer;
    return outer && (outer.calls.has(call) || outer.nested?.has(call)) ? outer.entry : this.ctx.sessionManager.getLeafId();
  }
  check(who: Lineage | undefined) {
    if (this.closed || !who || who.done || who.cancelled || who.away || this.moved())
      throw Error('Process is no longer active on this branch.');
    return who;
  }
  private session() {
    const { ctx } = this;
    return {
      id: this.root.id,
      parentId: null,
      name: ctx.sessionManager.getSessionName(),
      kind: 'session',
      socket: this.socket,
      createdAt: this.createdAt,
      state: ctx.isIdle() ? 'idle' : 'working',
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
  tools(current: () => Lineage | undefined, files: Pick<typeof this.files, 'write'>): ToolDefinition[] {
    const hub = this;
    const caller = () => hub.check(current());
    return [
      defineTool({
        ...transcriptCard('Processes'),
        name: 'processes',
        label: 'Processes',
        description:
          'Check progress without waiting. Returns your ID (self) and a read-only JSONL path valid until run end. With Agents, also your depth and available slots.\n' +
          'Live peers on this branch: id, parentId, state and accepts ("message", "stdin" or false). ' +
          (this.socket ? 'The session socket accepts one JSON line {from, input} per Unix connection. ' : '') +
          'Work you control: results, logs, pendingMessages and live activity with lastProgressAt. usage includes delegates; ownUsage excludes them.\n' +
          'On an agent, controlled: true means temporary supervision: collect its result or stop it, not read its history or resume it.',
        parameters: ours(Type.Object({}, strict)),
        outputSchema: Type.Object({
          self: id, path: id, count: Type.Integer(),
          freeSlots: Type.Optional(Type.Integer()), slotLimit: Type.Optional(Type.Integer()),
          depth: Type.Optional(Type.Integer()), maxDepth: Type.Optional(Type.Union([Type.Integer(), Type.Null()])),
        }),
        annotations: { readOnlyHint: true },
        async execute(_, _args, signal) {
          const who = caller();
          const file = await files.write(hub.rows(who), signal);
          return result({ self: who.id, ...file, ...hub.agents?.capacity(who) });
        },
      }),
      defineTool({
        ...processCard('send'),
        name: 'send',
        label: 'Send',
        description:
          'Send a message or write to Bash stdin. Acceptance is not a reply. Messages can wake the main session; pendingResume means delivery awaits resume.',
        parameters: ours(Type.Object({
          to: Type.String({ minLength: 1, description: 'Recipient ID. See accepts in the process listing.' }),
          input: Type.Union([Type.String(), Type.Null()], {
            description: 'Message text. For stdin, literal UTF-8 text without an added newline, or null for EOF.',
          }),
        }, strict)),
        outputSchema: Type.Object({ id, timestamp: Type.Optional(Type.Integer()), pendingResume: Type.Optional(Type.Boolean()) }),
        async execute(_, { to, input }, signal) {
          signal?.throwIfAborted();
          const who = caller(),
            target = hub.lookup(to, who);
          if (!target) throw Error(`No live process with this ID on this branch: ${to}`);
          const { line } = target;
          if (!line || (line.done && !line.box?.parked) || line.away || line.cancelled) throw Error(`Process closed: ${to}`);
          let timestamp: number | undefined;
          if (target.write) await target.write(input, signal);
          else if (input === null) throw Error('EOF requires an open Bash input pipe.');
          else if (line.box) {
            if (line === hub.root && !hub.senders.has(who)) {
              const sender = nameOf(hub.lookup(who.id, line));
              if (sender) hub.senders.set(who, sender);
            }
            timestamp = line.box.post(who, { input });
          } else throw Error(`Process does not accept messages: ${to}`);
          return result({ id: to, timestamp, pendingResume: line.box?.parked || undefined }, who === hub.root ? nameOf(target) : undefined);
        },
      }),
      defineTool({
        ...processCard('wait', id => {
          const who = current();
          return who && nameOf(hub.lookup(id, who));
        }),
        name: 'wait',
        label: 'Wait',
        description:
          'Consume one message or completion notice from any sender, not user input. Agents get uncollected messages automatically in conversation.\n' +
          'With completionOf, wait for results instead. Messages do not interrupt this wait. Collection clears your pending notices but keeps results.\n' +
          'Events: ready (not necessarily success), timeout, closed (sender inactive). User corrections interrupt direct waits. Script waits by ID can stay blocked; in the main session, timed waits for any message can return "interrupted".',
        parameters: ours(Type.Object(
          {
            messageFrom: Type.Optional(
              Type.String({
                minLength: 1,
                description: 'Only receive from this ID. Cannot combine with completionOf.',
              })
            ),
            completionOf: Type.Optional(
              Type.Union([id, Type.Array(id, { minItems: 1 })], {
                description: 'ID or IDs of work you control. Results follow request order, including unfinished tasks. After resume the ID selects the new run. Large batches may display only states or a count.',
              })
            ),
            mode: Type.Optional(
              Type.Union([Type.Literal('all'), Type.Literal('any')], {
                description: 'For completionOf, default all. Finished tasks count immediately.',
              })
            ),
            timeout_ms: Type.Optional(
              Type.Integer({
                minimum: 0,
                maximum: Number.MAX_SAFE_INTEGER,
                description: '0 polls immediately (completionOf includes live agent activity). Omit to wait indefinitely. Timeout leaves work running.',
              })
            ),
          },
          strict
        )),
        outputSchema: Type.Object({
          event: Type.String(), pendingResume: Type.Optional(Type.Boolean()),
          message: Type.Optional(
            Type.Object({
              from: id, timestamp: Type.Integer(),
              undelivered: Type.Optional(Type.Object({ timestamp: Type.Integer(), reason: Type.String() })),
              invocation: Type.Optional(Type.Integer()),
              input: Type.Optional(Type.String()),
              completion: Type.Optional(Type.Object(outcome)),
            })
          ),
          results: Type.Optional(
            Type.Array(
              Type.Object({
                id,
                ...outcome,
                activity: Type.Optional(Type.String()),
                activityStartedAt: Type.Optional(Type.Integer()),
                lastProgressAt: Type.Optional(Type.Integer()),
                toolName: Type.Optional(Type.String()),
                kind: Type.String(),
                invocation: Type.Optional(Type.Integer()),
              })
            )
          ),
        }),
        async execute(call, args, signal) {
          const who = caller();
          const pending = who === hub.root && !args.completionOf && who.box?.first(args.messageFrom);
          // Direct waits report steering as an error; timed inbox reads in scripts return an event.
          // Execution events preserve even empty parent IDs, unlike tool_call.
          const direct = who === hub.root ? hub.outer?.calls.has(call) && !hub.outer.nested?.has(call)
            : who.box?.directWaits?.has(call);
          const received = await wait(who, args, id => hub.lookup(id, who), hub.moves, signal, direct);
          if (received.message?.input !== undefined && who === hub.root) {
            const sender = pending ? hub.senders.get(pending.source) : nameOf(hub.lookup(received.message.from, who));
            return result(received, sender);
          }
          return reply(received);
        },
      }),
      defineTool({
        ...processCard('stop'),
        name: 'stop',
        label: 'Stop',
        description:
          'Cancel work you control and its descendants (Bash: original process group). For failed agents, also discards unread mail. Otherwise, finished work only loses its pending notice.',
        parameters: ours(Type.Object({ id: Type.String({ minLength: 1, description: 'Process ID.' }) }, strict)),
        outputSchema: ok,
        async execute(_, { id }, signal) {
          signal?.throwIfAborted();
          const who = caller();
          const target = hub.lookup(id, who);
          if (!target?.controlled) throw Error(`Unknown or uncontrolled process: ${id}`);
          if (target.line) cancelTree(target.line, target.inherited ? 'supervisor' : 'caller');
          return result({ id }, who === hub.root ? nameOf(target) : undefined);
        },
      }),
    ];
  }
}

// Extensions may be separately installed, reloaded or loaded in either order.
// A Pi event bus can also be shared by multiple SDK sessions.
export function join(pi: ExtensionAPI, ctx: ExtensionContext, externalInbox = true) {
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
  const hub = new Processes(pi, ctx, externalInbox);
  const off = pi.events.on(key, data => {
    const request = data as { manager: unknown; accept(hub: Processes): void };
    if (request.manager === manager) request.accept(hub);
  });
  pi.on('session_shutdown', () => {
    off?.();
  });
  return hub;
}
