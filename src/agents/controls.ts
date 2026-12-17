import { defineTool, type ToolDefinition } from '@earendil-works/pi-coding-agent';
import { Type, type Static } from 'typebox';
import type { Agents } from './agents.ts';
import { outputSchema as snapshotSchema } from './history.ts';
import { add } from '../shared/usage.ts';
import { agentCards, transcriptCard } from '../shared/activity.ts';
import type { Args, Job, Owner, RecordData } from './types.ts';
import { roster } from './profiles.ts';
import { errorText, isLive, summary } from './records.ts';

const { cardDetails, cards } = agentCards();
const listing = transcriptCard('Agents');

const str = Type.Optional(Type.String()), num = Type.Optional(Type.Number()), flag = Type.Optional(Type.Boolean());
const tokens = { input: Type.Number(), output: Type.Number(), cacheRead: Type.Number(), cacheWrite: Type.Number() };
const metering = Type.Optional(Type.Object({ ...tokens, totalTokens: Type.Number(), cost: Type.Object({ ...tokens, total: Type.Number() }) }));
const output = Type.Object({
  status: Type.String(), id: str, type: str, handle: str, description: str,
  model: str, thinking: str, inheritContext: flag, maxMinutes: num, result: str, error: str,
  partial: flag, stopReason: str, modelStopReason: str, limit: str, settling: flag, saved: flag,
  alreadyRead: flag, startedAt: num, completedAt: num, toolUses: num,
  timedOut: Type.Optional(Type.Boolean({ description: 'Wait expired; the agent is still pending.' })),
  ownUsage: metering, usage: metering,
});
type Data = Static<typeof output>;
const field = (description: string) => Type.String({ description });
const bool = (description: string) => Type.Optional(Type.Boolean({ description }));
function report(d: Data) {
  const label = d.error && !d.type ? d.error : `Agent: ${d.id} (${d.description})\nType: ${d.type} | Status: ${d.status}`;
  return [label, d.timedOut && 'Wait timed out.', d.settling && 'Still settling.', d.partial && d.result && 'Partial output.',
    d.type && d.error && `Agent failed: ${d.error}`, d.result || (!d.error && d.alreadyRead && 'Result already read.')]
    .filter(Boolean).join('\n');
}
async function wait(records: RecordData[], any: boolean, timeout?: number, signal?: AbortSignal) {
  const pending = records.filter(isLive).filter(j => !j.settled);
  signal?.throwIfAborted();
  if (!pending.length || (any && records.some(j => isLive(j) && j.settled && !j.consumed))) return;
  const end = Promise.withResolvers<boolean>();
  const abort = () => end.reject(signal?.reason);
  const timer = timeout == null ? undefined : setTimeout(() => end.resolve(true), timeout);
  signal?.addEventListener('abort', abort);
  try {
    const runs = pending.map(j => j.done);
    return await Promise.race([end.promise, (any ? Promise.race(runs) : Promise.all(runs)).then(() => false)]);
  } finally { clearTimeout(timer); signal?.removeEventListener('abort', abort); }
}

function description(app: Agents, owner?: Owner) {
  const allowed = owner?.lineage?.allowedSubagents;
  const profiles = [...app.registry.values()].filter(p => !allowed || allowed === 'all' || allowed.some(n => n.toLowerCase() === p.name.toLowerCase()));
  const types = roster(profiles);
  const background = owner?.program
    ? 'Background calls return an ID. Collect answers with agent_result before the program exits; outstanding agents will stop.'
    : 'Background calls return an ID and notify you on completion. Notifications may omit long answers.';
  return `Delegates a task to a new subagent or resumes a finished one. ${background} Foreground calls wait and return the result directly. Pinned profile settings override launch arguments.\n${types}`;
}

export function controls(app: Agents, initial?: Owner): ToolDefinition[] {
  // A bound child keeps these functions across live resumes. Resolve its current run by ID.
  const program = initial?.program;
  const owner = () => {
    if (program && initial.settled) throw Error('Agent owner is no longer active.');
    return initial && !initial.program ? app.jobs.get(initial.id) ?? initial : initial;
  };
  const find = (id: string) => app.find(id, owner());
  const ref = initial ? 'ID' : 'ID or handle';
  const missing = (id: string, running = false) => initial
    ? `${running ? 'Running nested' : 'Nested'} agent not found or not owned by this parent: "${id}".`
    : `${running ? 'Running agent' : 'Agent'} not found: "${id}".`;
  const id = field(`Subagent ${ref}.`);
  const files = initial?.files ?? app.files;
  function result(text: string, structuredContent: Data | Data[], isError = false, name?: string) {
    for (const row of Array.isArray(structuredContent) ? structuredContent : [structuredContent])
      for (const key of Object.keys(row) as (keyof Data)[]) if (row[key] === undefined) delete row[key];
    const details = initial ? {} : cardDetails(structuredContent, name);
    return { content: [{ type: 'text' as const, text }], details, structuredContent, isError };
  }
  function fail(e: unknown) {
    const error = errorText(e);
    return result(error, { status: 'error', error }, true);
  }
  const tool = defineTool({
    ...(!initial && cards.agent),
    name: 'agent', label: 'Agent', description: description(app, initial), outputSchema: output,
    parameters: Type.Object({
      prompt: field('Task for a new subagent or follow-up message on resume.'), description: field('Short label shown in the UI.'),
      ...(!initial && { name: Type.Optional(field('Optional handle, normalized to lowercase letters, digits, underscores and hyphens. Conflicts get a numeric suffix.')) }),
      subagent_type: Type.Optional(field('Profile name. Required for a new subagent. A resumed subagent keeps its original profile.')),
      model: Type.Optional(field('With a model list, only listed provider/model IDs are valid and the first is the default. Without a list or pin, the subagent inherits your model unless you specify a provider/model ID.')),
      thinking: Type.Optional(field('off, minimal, low, medium, high, xhigh, max.')),
      max_minutes: Type.Optional(Type.Number({ exclusiveMinimum: 0, description: 'Minutes before Pi asks the subagent to finish this invocation. Pi stops it one minute later if still running. No time limit by default.' })),
      run_in_background: bool(`Default: ${!initial && app.settings.backgroundByDefault}.`),
      resume: Type.Optional(field(`${ref} of a finished subagent. Continues its conversation with the same profile, model and thinking level. The new result replaces the previous one under the same ID. Resume ignores isolated and inherit_context. Reopening from disk does not restore parent_history access.`)),
      isolated: bool('Built-in tools only, without extensions, skills or delegation. This does not isolate the filesystem.'),
      inherit_context: bool(program ? 'Ignored. A program has no conversation to inherit.' : 'Default false. Grants the subagent access to a snapshot of your conversation at launch via parent_history. Isolated subagents receive the active conversation text instead.'),
    }, { additionalProperties: false }),
    async execute(_, args, signal, update, ctx) {
      signal?.throwIfAborted();
      let j: Job;
      try {
        if (args.thinking && !['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'].includes(args.thinking)) throw Error('Invalid thinking level.');
        j = app.spawn(ctx, args as Args, owner());
      } catch (e) { return fail(e); }
      if (j.background && args.resume && j.sessionFile && !j.session && j.status !== 'queued') {
        await j.started;
        if (j.status === 'error') { app.consume(j); return result(report(summary(j)), summary(j), true); }
      }
      const foreground = !j.background;
      if (foreground) {
        const abort = () => {
          if (j.background) return;
          // Unwinding a program or an implicitly stopped parent is not an explicit tree kill.
          const parent = j.owner;
          const cleanup = parent?.program || parent?.controller.signal.aborted;
          app.stop(j, cleanup ? 'owner_end' : 'caller');
        };
        const detached = Promise.withResolvers<void>();
        if (!initial) j.detached = () => { j.background = true; app.records.save(j); detached.resolve(); };
        signal?.addEventListener('abort', abort);
        try {
          update?.(result(`Agent: ${j.id} · ${j.description} · ${j.status}`, summary(j)));
          await Promise.race([j.done, detached.promise]);
        } finally { j.detached = undefined; signal?.removeEventListener('abort', abort); }
      }
      if (j.background) {
        if (initial) return result(`Agent ${j.id}: ${j.status}.`, summary(j, false));
        const launched = result(`Agent ID: ${j.id}${j.handle ? ` (${j.handle})` : ''} · background · ${j.status}`, summary(j, false));
        if (foreground) Object.assign(launched.details, { detached: true });
        return launched;
      }
      const data = summary(j);
      app.consume(j);
      return result(report(data), data, j.status === 'error');
    },
  });
  const get = defineTool({
    ...(!initial && {
      ...cards.result,
      renderResult(value, options, theme, ctx) {
        const view = (ctx.args as { agent_id?: unknown })?.agent_id === undefined ? listing : cards.result;
        return view.renderResult!(value, options, theme, ctx);
      },
    }),
    name: 'agent_result', label: 'Agent results', outputSchema: Type.Union([output, Type.Array(output), snapshotSchema]),
    description: 'Returns subagent status and results, including answers omitted from completion notifications. Receiving a notification does not mark a result as read. Reading a finished result suppresses its pending notification. In Code Mode, ownUsage covers the subagent alone and usage includes its descendants. Both totals span resumes.',
    parameters: Type.Object({
      agent_id: Type.Optional(Type.Union([Type.String(), Type.Array(Type.String(), { minItems: 1 })],
        { description: `Subagent ${ref}, or an array of them. Omit to export all visible runs and answers as read-only JSONL, oldest start first, without waiting or marking results read. Returns {path, count}; the file expires when your run ends.` })),
      wait: Type.Optional(Type.Union([Type.Boolean(), Type.Literal('all'), Type.Literal('any')],
        { description: 'false (default) returns immediately. true or "all" waits for all requested subagents. "any" waits for an unread result. Previously read answers are omitted in this mode, but their status is still returned.' })),
      timeout_ms: Type.Optional(Type.Integer({ minimum: 0, maximum: 3_600_000, description: 'Limits only the wait, not the subagent’s runtime. Default: no timeout.' })),
    }),
    async execute(_, { agent_id, wait: mode, timeout_ms }, signal) {
      if (agent_id === undefined) {
        signal?.throwIfAborted();
        const rows = app.discover(owner()).sort((a, b) => a.startedAt - b.startedAt).map(r => {
          const row: Data = summary(r);
          // Live usage counters can change while the snapshot is written.
          if (isLive(r) && !r.settled) {
            if (r.usage) row.usage = add(undefined, r.usage);
            if (r.ownUsage) row.ownUsage = add(undefined, r.ownUsage);
          }
          if (app.records.read.has(r)) row.alreadyRead = true;
          return row;
        });
        const structuredContent = await files.write(rows, signal);
        return { content: [{ type: 'text', text: JSON.stringify(structuredContent) }], details: {}, structuredContent };
      }
      const items = new Map<string, RecordData | undefined>();
      for (const ref of [agent_id].flat()) {
        const r = find(ref);
        items.set(r?.id ?? ref, r);
      }
      const found = [...items.values()].filter((r): r is RecordData => !!r);
      const read = app.records.read;
      const available = mode === 'any' && found.some(r => !isLive(r) && !read.has(r));
      const timeout = mode && !available && await wait(found, mode === 'any', timeout_ms, signal);
      signal?.throwIfAborted();
      const data: Data[] = [...items].map(([id, r]) => {
        if (!r) return { id, status: 'error', error: missing(id) };
        const wasRead = isLive(r) ? r.consumed : read.has(r);
        const d: Data = summary(r, !(mode === 'any' && wasRead));
        if (wasRead) d.alreadyRead = true;
        if (!app.consume(r) && timeout) d.timedOut = true;
        return d;
      });
      return result(data.map(report).join('\n\n---\n\n'), Array.isArray(agent_id) ? data : data[0], !found.length);
    },
  });
  const steer = defineTool({
    ...(!initial && cards.steer),
    name: 'agent_steer', label: 'Steer agent',
    outputSchema: Type.Object({ status: Type.String(), id: str, error: str }),
    description: 'Sends a message to a running or queued subagent. Delivery does not interrupt a tool call in progress.',
    parameters: Type.Object({ agent_id: id, message: field('Message to the subagent. Empty or whitespace-only messages are rejected.') }),
    async execute(_, { agent_id, message }) {
      const j = find(agent_id);
      if (!j || !isLive(j) || !app.steer(j, message)) return fail(missing(agent_id, true));
      const status = j.session && j.status !== 'queued' ? 'sent' : 'queued';
      return result(`Message ${status} for ${j.id}.`, { id: j.id, status }, false, j.handle);
    },
  });
  const stop = defineTool({
    ...(!initial && cards.stop),
    name: 'agent_stop', label: 'Stop agent', outputSchema: output,
    description: 'Cancels a running or queued subagent and its descendants. Returns any available partial output.',
    parameters: Type.Object({ agent_id: id }),
    async execute(_, { agent_id }, signal) {
      signal?.throwIfAborted();
      const j = find(agent_id);
      if (!j || !isLive(j) || !app.stop(j)) return fail(missing(agent_id, true));
      await wait([j], false, undefined, signal);
      signal?.throwIfAborted();
      const data = summary(j);
      app.consume(j);
      return result(report(data), data);
    },
  });
  return [tool, get, steer, stop, files.subagentTool((id, ctx) => {
    const r = find(id);
    if (!r) return;
    if (isLive(r)) return r.session?.sessionManager;
    if (r.sessionFile && r.sessionLeaf) return { file: r.sessionFile, leafId: r.sessionLeaf, parent: ctx.sessionManager };
  }, !!initial)];
}
