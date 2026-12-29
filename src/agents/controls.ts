import { defineTool, type ExtensionAPI, type ExtensionContext, type ToolDefinition } from '@earendil-works/pi-coding-agent';
import { Type } from 'typebox';
import { ours } from '../shared/loadout.ts';
import type { Agents } from './agents.ts';
import { captureHistory } from './history.ts';
import { registerHistory } from '../shared/history-tool.ts';
import { processCard } from '../shared/cards.ts';
import type { Args, Owner } from './types.ts';
import { roster } from './profiles.ts';
import { isLive } from './records.ts';

const field = (description: string) => Type.String({ description });
const bool = (description: string) => Type.Optional(Type.Boolean({ description }));
function description(app: Agents, owner?: Owner) {
  const { maxConcurrent, maxSubagentDepth } = app.settings;
  const depth = maxSubagentDepth === null ? 'No depth limit (maxDepth: null). Profiles can restrict delegation.'
    : maxSubagentDepth <= 1 ? 'Only the main agent can delegate.'
    : `Maximum depth ${maxSubagentDepth} (main: 0); profiles can restrict delegation further.`;
  const queue = owner?.lineage.depth ? 'Nested launches do not queue.' : 'Your excess launches queue. Nested launches do not.';
  return `Start or resume a subagent. ${maxConcurrent} shared subagent slot${maxConcurrent === 1 ? '' : 's'}; waiting agents keep theirs. ${depth} ${queue} ` +
    'Returns immediately with id, invocation, state (running or queued), freeSlots after acceptance, slotLimit, worker depth and maxDepth. ' +
    'Resumes keep the ID and increment invocation. On error, unread mail waits for resume. Surviving children keep working; you can collect their results or stop them until their parent resumes. Profiles are read at launch. Pins take precedence. Extensions can add tools. Only profiles marked "inherits instructions" receive your project instructions.' +
    `${owner?.program ? ' Queued and running subagents stop when this program ends.' : ''}`;
}

// A child keeps its tool definitions across live resumes, not its old invocation.
export function current(app: Agents, initial?: Owner) {
  return initial && !initial.program ? (app.jobs.get(initial.id) ?? initial) : initial;
}
export function agentHistory(pi: ExtensionAPI, ctx: ExtensionContext, app: Agents, initial?: Owner) {
  const files = initial?.files ?? app.files;
  registerHistory(pi, ctx, {
    shared: !!(initial && !initial.program && initial.parentHistory),
    async agent(id, context, signal) {
      const owner = current(app, initial);
      const who = app.hub.check(owner?.lineage ?? app.hub.root);
      if (owner && !owner.program && owner.parentHistory && (id === 'parent' || id === owner.parentId))
        return files.get(owner.parentHistory, signal);
      const record = app.owned(id, who);
      if (record && isLive(record) && record.session)
        return files.get(captureHistory(record.session.sessionManager), signal, true);
      if (record?.sessionFile && record.sessionLeaf)
        return files.get(
          {
            file: record.sessionFile,
            leafId: record.sessionLeaf,
            parent: owner?.program ? app.ctx!.sessionManager : context.sessionManager,
          },
          signal
        );
      throw Error('Subagent history unavailable.');
    },
  });
}
export function launch(app: Agents, initial?: Owner): ToolDefinition {
  const allowed = initial?.lineage.allowedSubagents;
  const shown = roster([...app.registry.values()].filter(
    p => !allowed || allowed === 'all' || allowed.some(n => n.toLowerCase() === p.name.toLowerCase())
  ));
  return defineTool({
    ...(!initial && processCard('agent_run')),
    name: 'agent_run',
    label: 'Run agent',
    description: [description(app, initial), ...shown].join('\n'),
    outputSchema: Type.Object({
      id: Type.String(), invocation: Type.Integer(), state: Type.Union([Type.Literal('running'), Type.Literal('queued')]),
      profileUpdate: Type.Optional(field('Current profile entry if different from the one listed.')),
      freeSlots: Type.Integer(), slotLimit: Type.Integer(), depth: Type.Integer(), maxDepth: Type.Union([Type.Integer(), Type.Null()]),
    }),
    parameters: ours(Type.Object(
      {
        prompt: field('Assignment or follow-up on resume.'),
        description: field('Short task description visible in the terminal and to peers.'),
        name: Type.Optional(field('Display name. Duplicates allowed.')),
        subagent_type: Type.Optional(field('Profile name. Required unless resuming.')),
        model: Type.Optional(
          field(
            'Exact provider/model ID. New agents default to your model unless the profile pins one or lists choices (first by default).'
          )
        ),
        thinking: Type.Optional(field('Reasoning effort: off, minimal, low, medium, high, xhigh, max.')),
        notify: bool('Notify the caller on completion (default true).'),
        resume: Type.Optional(
          field(
            'ID of your own finished delegate. In-memory resumes keep the original instructions even after profile edits. Omit model or thinking to keep that setting. Reopening from disk does not restore parent history access.'
          )
        ),
        isolated: bool('New agents only. Built-in tools, shared filesystem. No extensions, skills, delegation or peer messaging. Default false.'),
        ...(!initial?.program && {
          inherit_context: bool(
            'New agents only. Share a conversation snapshot if history is permitted. Isolated agents get text and summaries without tool calls or results. Encrypted OpenAI checkpoints appear as placeholders. Default false.'
          ),
        }),
      },
      { additionalProperties: false }
    )),
    async execute(_, args, signal, _update, ctx) {
      signal?.throwIfAborted();
      if (args.thinking !== undefined && !['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'].includes(args.thinking))
        throw Error('Invalid thinking level.');
      const j = app.spawn(ctx, args as Args, current(app, initial));
      // A synchronous start listener can already have changed status to stopped.
      const state = j.startedAt === undefined ? 'queued' : 'running';
      // Compare only what we advertised. Never echo the profile body or claim a model has answered.
      const [entry] = roster([j.profile]);
      const structuredContent = { id: j.id, invocation: j.invocation, state, ...app.capacity(j.lineage),
        ...(!shown.includes(entry) && { profileUpdate: j.invocation > 1 && j.session ? `${entry} (resumed with original instructions)` : entry }) };
      // Resumes need not supply either label. Keep the resolved identity for display and replay only.
      const details = { name: j.handle?.slice(0, 256), profile: j.type.slice(0, 256) };
      return { content: [{ type: 'text', text: JSON.stringify(structuredContent) }], details, structuredContent };
    },
  });
}
