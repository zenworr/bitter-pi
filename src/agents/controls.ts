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
  return `Start or resume a subagent. Returns its ID and invocation immediately, even when queued. Pinned profile settings take precedence.${owner?.program ? ' Collect answers before returning; outstanding agents stop when the program exits.' : ''}\n${roster(profiles)}`;
}

// A child keeps its tool definitions across live resumes, not its old inbox.
export function current(app: Agents, initial?: Owner) {
  return initial && !initial.program ? (app.jobs.get(initial.id) ?? initial) : initial;
}
export function agentHistory(pi: ExtensionAPI, ctx: ExtensionContext, app: Agents, initial?: Owner) {
  if (legacyExcludes.has('history')) return;
  const files = initial?.files ?? app.files;
  registerHistory(pi, ctx, {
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
        prompt: field('Task for a new agent or follow-up on resume.'),
        description: field('Short task description.'),
        name: Type.Optional(field('Display label. Names may repeat.')),
        subagent_type: Type.Optional(field('Profile for a new agent. Required unless resuming.')),
        model: Type.Optional(
          field(
            'Provider/model ID. A profile list limits the choice and defaults to its first model. Otherwise the agent inherits your model.'
          )
        ),
        thinking: Type.Optional(field('off, minimal, low, medium, high, xhigh, max.')),
        max_minutes: Type.Optional(
          Type.Number({
            exclusiveMinimum: 0,
            description: 'Minutes before Pi asks the agent to finish. Pi stops it one minute later if still running.',
          })
        ),
        notify: bool('Send a completion notice to the caller. Default true.'),
        resume: Type.Optional(
          field(
            'ID of a finished agent. Keeps its conversation, profile, model and thinking level. Reopening from disk does not restore parent history access.'
          )
        ),
        isolated: bool('Built-in tools only, without extensions, skills or delegation. Does not isolate the filesystem.'),
        ...(!initial?.program && {
          inherit_context: bool(
            'Grant a snapshot of your conversation through history({id: parentId}). Isolated agents receive active conversation text instead. Default false.'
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
