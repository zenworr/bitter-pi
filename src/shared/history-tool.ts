import { Type } from 'typebox';
import { ours } from './loadout.ts';
import type { ExtensionAPI, ExtensionContext, ExtensionToolContext } from '@earendil-works/pi-coding-agent';
import { transcriptCard } from './activity.ts';
import { transcriptDescription } from './transcript.ts';

type Export = { path: string; count: number };
type Sources = {
  current?: (ctx: ExtensionToolContext, signal?: AbortSignal) => Promise<Export>;
  agent?: (id: string, ctx: ExtensionToolContext, signal?: AbortSignal) => Promise<Export>;
  shared?: boolean;
};

// Only the first contributor registers the tool. A later one updates the
// definition through the same Pi extension, not a competing registration.
export function registerHistory(pi: ExtensionAPI, ctx: ExtensionContext, source: Sources) {
  const key = 'bitter-pi:history';
  const manager = ctx.sessionManager;
  const request = { manager, source, joined: false };
  pi.events.emit(key, request);
  if (request.joined) return;
  // Nested callers get structured output only. Pi passes the same input to execute.
  const nested = new WeakSet<object>();
  pi.on('tool_call', e => {
    if (e.toolName === 'history' && e.parentToolCallId !== undefined) nested.add(e.input);
  });
  const off = pi.events.on(key, data => {
    const other = data as typeof request;
    if (other.manager !== manager) return;
    other.joined = true;
    Object.assign(source, other.source);
    register();
  });
  pi.on('session_shutdown', () => {
    off?.();
  });
  function register() {
    const { current, agent } = source;
    const id = Type.String({
      minLength: 1,
      description: source.shared
        ? 'ID of a subagent you control. Use "parent" or your parentId for the conversation snapshot shared with you at launch.'
        : 'ID of a subagent you control.',
    });
    const description = [
      current ? 'Export the current conversation branch.' : 'Export a conversation transcript by ID.',
      current && agent && 'An id selects a different transcript.',
      transcriptDescription,
      'Path expires at run end.',
      current && 'A refresh can extend or replace the file; count reflects the rows at export time.',
    ]
      .filter(Boolean)
      .join(' ');
    const parameters = Type.Object(agent ? { id: current ? Type.Optional(id) : id } : {}, { additionalProperties: false });
    pi.registerTool({
      ...transcriptCard('History'),
      name: 'history',
      label: 'History',
      description,
      parameters: ours(parameters, current ? 'branch-history' : true),
      outputSchema: Type.Object({ path: Type.String(), count: Type.Integer() }),
      async execute(_call, args, signal, _update, context) {
        const { id } = args as { id?: string };
        const structuredContent = id === undefined ? await current?.(context, signal) : await agent?.(id, context, signal);
        if (!structuredContent) throw Error(id === undefined
          ? 'History cannot export the current conversation in this session.'
          : 'History cannot export subagent conversations in this session.');
        signal?.throwIfAborted();
        pi.events.emit('bitter-pi:history:exported', {
          sessionId: manager.getSessionId(), source: id === undefined ? 'current' : 'agent', count: structuredContent.count,
        });
        const content = nested.delete(args) ? [] : [{ type: 'text' as const, text: JSON.stringify(structuredContent) }];
        return { content, details: {}, structuredContent };
      },
    });
  }
  register();
}
