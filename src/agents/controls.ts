import { legacyExcludes } from '../shared/exclusions.ts';
import { defineTool, type ExtensionAPI, type ExtensionContext, type ToolDefinition } from '@earendil-works/pi-coding-agent';
import { Type } from 'typebox';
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
  const allowed = owner?.lineage.allowedSubagents;
  const profiles = [...app.registry.values()].filter(
    p => !allowed || allowed === 'all' || allowed.some(n => n.toLowerCase() === p.name.toLowerCase())
  );
  const slots = owner?.lineage.depth ? 'or fails when all slots are full' : 'even when queued';
  return `Start or resume a subagent. Returns { id, invocation } immediately, ${slots}. Resumes keep the ID and increment invocation. Pinned profile settings take precedence. Only profiles marked "inherits instructions" receive your project instructions.${owner?.program ? ' Queued and running subagents stop when this program ends.' : ''}\n${roster(profiles)}`;
}

// A child keeps its tool definitions across live resumes, not its old inbox.
export function current(app: Agents, initial?: Owner) {
  return initial && !initial.program ? (app.jobs.get(initial.id) ?? initial) : initial;
}
export function agentHistory(pi: ExtensionAPI, ctx: ExtensionContext, app: Agents, initial?: Owner) {
  if (legacyExcludes.has('history')) return;
  const files = initial?.files ?? app.files;
  registerHistory(pi, ctx, {
    shared: !!(initial && !initial.program && initial.parentHistory),
    async agent(id, context, signal) {
      const owner = current(app, initial);
      app.hub.check(owner?.lineage ?? app.hub.root);
      if (owner && !owner.program && owner.parentHistory && id === owner.parentId)
        return files.get(owner.parentHistory, signal);
      const record = app.find(id, owner);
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
  return defineTool({
    ...(!initial && processCard('agent_run')),
    name: 'agent_run',
    label: 'Run agent',
    description: description(app, initial),
    outputSchema: Type.Object({ id: Type.String(), invocation: Type.Integer() }),
    parameters: Type.Object(
      {
        prompt: field('Assignment or follow-up on resume.'),
        description: field('Short task description visible in the terminal and to peers.'),
        name: Type.Optional(field('Display name. Duplicates allowed.')),
        subagent_type: Type.Optional(field('Profile name. Required unless resuming.')),
        model: Type.Optional(
          field(
            'Exact provider/model ID. Defaults to your model unless the profile pins one or lists choices (first by default).'
          )
        ),
        thinking: Type.Optional(field('Reasoning effort: off, minimal, low, medium, high, xhigh, max.')),
        max_minutes: Type.Optional(
          Type.Number({
            exclusiveMinimum: 0,
            description: 'Minutes before a warning is queued, then one minute to finish. No deadline by default.',
          })
        ),
        notify: bool('Notify the caller on completion (default true).'),
        resume: Type.Optional(
          field(
            'ID of a finished agent. Preserves its conversation, profile, model and reasoning effort. Reopening from disk does not restore parent history access.'
          )
        ),
        isolated: bool('New agents only. Built-in tools, shared filesystem. No extensions, skills, delegation or peer messaging. Default false.'),
        ...(!initial?.program && {
          inherit_context: bool(
            'New agents only. Share a conversation snapshot if history is permitted. Isolated agents get text and summaries without tool calls or results. Default false.'
          ),
        }),
      },
      { additionalProperties: false }
    ),
    async execute(_, args, signal, _update, ctx) {
      signal?.throwIfAborted();
      if (args.thinking && !['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'].includes(args.thinking))
        throw Error('Invalid thinking level.');
      const j = app.spawn(ctx, args as Args, current(app, initial));
      const structuredContent = { id: j.id, invocation: j.invocation };
      return { content: [{ type: 'text', text: JSON.stringify(structuredContent) }], details: {}, structuredContent };
    },
  });
}
