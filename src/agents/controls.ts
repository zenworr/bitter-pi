import { defineTool, type ExtensionAPI, type ExtensionContext, type ToolDefinition } from '@earendil-works/pi-coding-agent';
import { Type } from 'typebox';
import { ours } from '../shared/loadout.ts';
import type { Agents } from './agents.ts';
import { captureHistory, savedPolicy } from './history.ts';
import { registerHistory } from '../shared/history-tool.ts';
import { processCard } from '../shared/cards.ts';
import type { Args, Owner } from './types.ts';
import { permitted, roster } from './profiles.ts';
import { isLive } from './records.ts';

const field = (description: string) => Type.String({ description });
const bool = (description: string) => Type.Optional(Type.Boolean({ description }));
function description(app: Agents, owner?: Owner) {
  const { maxConcurrent, maxSubagentDepth } = app.settings;
  const depth = maxSubagentDepth === null ? 'No depth limit (maxDepth: null). Profiles can restrict delegation.'
    : maxSubagentDepth <= 1 ? 'Only the main agent can delegate.'
    : `Maximum depth ${maxSubagentDepth} (main: 0); profiles can restrict delegation further.`;
  const queue = owner?.lineage.depth ? 'Nested launches do not queue.' : 'Only top-level launches queue when full.';
  return 'Start or resume a subagent. Immediately returns its ID, run number (invocation), depth and free slots.\n' +
    `${maxConcurrent} shared subagent slot${maxConcurrent === 1 ? '' : 's'}; waiting agents keep theirs. ${queue} ${depth}\n` +
    (owner?.program ? 'This program has no conversation to share, even if a profile pins inherit_context. Queued and running subagents stop when this program ends.\n' : '') +
    'On failure its workers keep running. You can collect their results or stop them until the agent resumes with its unread messages.\n' +
    'Profiles are read at launch. Pins override arguments. Unpinned built-ins inherit from you. Host limits apply. Extensions can add tools. Project instructions are shared only where marked:';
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
            policy: savedPolicy(record),
            parent: owner?.program ? app.ctx!.sessionManager : context.sessionManager,
          },
          signal
        );
      throw Error('Subagent history unavailable.');
    },
  });
}
export function launch(app: Agents, initial?: Owner): ToolDefinition {
  const shown = roster([...app.registry.values()].filter(permitted(app.registry, initial ? initial.lineage.allowedSubagents : 'all')));
  return defineTool({
    ...(!initial && processCard('agent_run')),
    name: 'agent_run',
    label: 'Run agent',
    description: [description(app, initial), ...shown].join('\n'),
    outputSchema: Type.Object({
      id: Type.String(), invocation: Type.Integer(), state: Type.Union([Type.Literal('running'), Type.Literal('queued')]),
      builtins: Type.Array(Type.String(), { description: 'Built-ins selected at acceptance, excluding extensions.' }),
      previousBuiltins: Type.Optional(Type.Array(Type.String(), { description: 'Prior selection if changed on resume.' })),
      profileUpdate: Type.Optional(field('Current profile entry if different from the one listed.')),
      freeSlots: Type.Integer(), slotLimit: Type.Integer(), depth: Type.Integer(), maxDepth: Type.Union([Type.Integer(), Type.Null()]),
    }),
    parameters: ours(Type.Object(
      {
        prompt: field('Assignment or follow-up on resume.'),
        description: field('Short task description visible in the terminal and to peers.'),
        name: Type.Optional(field('Display name. Duplicates allowed.')),
        subagent_type: Type.Optional(field('Profile name. Required for new agents.')),
        model: Type.Optional(
          field(
            'Exact provider/model ID. Defaults to the first profile choice or your model.'
          )
        ),
        thinking: Type.Optional(field('Reasoning effort: off, minimal, low, medium, high, xhigh, max.')),
        notify: bool('Default true. Send you a completion notice.'),
        resume: Type.Optional(
          field(
            'ID of a finished agent you started. Continues its conversation as a new run. Omit model or thinking to keep it. In memory, original instructions and built-ins survive. Reopening from disk reselects built-ins and loses parent history access.'
          )
        ),
        isolated: bool('Disable messaging, delegation, extensions and skills. Built-in tools only. Files stay shared' +
          (initial?.program ? '.' : '; inherit_context still applies.') + ' New agents only, default false.'),
        ...(!initial?.program && {
          inherit_context: bool(
            'Share your conversation with a new agent, independently of project instructions. Default false. If enabled and history is allowed:\nisolated=false: read a snapshot via history, not in the prompt.\nisolated=true: text and summaries go into the prompt, without tool calls or results. Encrypted OpenAI checkpoints appear as placeholders.'
          ),
        }),
      },
      { additionalProperties: false }
    )),
    async execute(_, args, signal, _update, ctx) {
      // Pi invokes policy and entry_appended listeners synchronously. A reentrant
      // request must observe the first launch's committed ownership and slots.
      if (app.admitting) await Promise.resolve();
      signal?.throwIfAborted();
      if (args.thinking !== undefined && !['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'].includes(args.thinking))
        throw Error('Invalid thinking level.');
      const launch = app.launch(ctx, args as Args, current(app, initial), signal);
      const j = launch instanceof Promise ? await launch : launch;
      // A synchronous start listener can already have changed status to stopped.
      const state = j.startedAt === undefined ? 'queued' : 'running';
      // Compare only what we advertised. Never echo the profile body or claim a model has answered.
      const [entry] = roster([j.profile]);
      const previous = j.previousBuiltins;
      const changed = previous && (previous.length !== j.builtins.length || previous.some(name => !j.builtins.includes(name)));
      const structuredContent = { id: j.id, invocation: j.invocation, state, ...app.capacity(j.lineage),
        builtins: [...j.builtins], ...(changed && { previousBuiltins: [...previous] }),
        ...(!shown.includes(entry) && { profileUpdate: j.invocation > 1 && j.session ? `${entry} (resumed with original instructions)` : entry }) };
      // Resumes need not supply either label. Keep the resolved identity for display and replay only.
      const details = { name: j.handle?.slice(0, 256), profile: j.type.slice(0, 256) };
      return { content: [{ type: 'text', text: JSON.stringify(structuredContent) }], details, structuredContent };
    },
  });
}
