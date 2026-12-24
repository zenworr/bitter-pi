import { Type } from 'typebox';
import { ours } from './loadout.ts';
import type { ExtensionAPI, ExtensionContext, ExtensionToolContext } from '@earendil-works/pi-coding-agent';
import { transcriptCard } from './activity.ts';
import { branchHistory, scriptExpiry } from './history-note.ts';
import { transcriptDescription } from './transcript.ts';

// The enclosing script ID for this branch (empty for a direct call), or the selected agent ID.
type Read = (ref: string, ctx: ExtensionToolContext, signal?: AbortSignal) => Promise<{ path: string; count: number }>;
type Sources = { current?: Read; agent?: Read; shared?: boolean };

// Only the first contributor registers the tool. A later one updates the
// definition through the same Pi extension, not a competing registration.
export function registerHistory(pi: ExtensionAPI, ctx: ExtensionContext, source: Sources) {
  const key = 'bitter-pi:history';
  const manager = ctx.sessionManager;
  const request = { manager, source, joined: false };
  pi.events.emit(key, request);
  if (request.joined) return;
  // Top-level call IDs are opaque and can themselves contain slashes.
  const parents = new Map<string, string>();
  pi.on('tool_execution_start', e => {
    if (e.toolName === 'history' && e.parentToolCallId) parents.set(e.toolCallId, e.parentToolCallId);
  });
  pi.on('tool_execution_end', e => {
    if (e.toolName === 'history') parents.delete(e.toolCallId);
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
        ? 'ID of a subagent you control, or your parentId for the conversation snapshot shared with you at launch.'
        : 'ID of a subagent you control.',
    });
    const description = [
      current ? branchHistory : 'Export a conversation transcript by ID.',
      current && agent && 'An id selects a different transcript.',
      transcriptDescription,
    ]
      .filter(Boolean)
      .join(' ');
    pi.registerTool({
      ...transcriptCard('History'),
      name: 'history',
      label: 'History',
      description,
      promptGuidelines: [
        'The path returned by history expires at run end.',
        ...(current ? [scriptExpiry] : []),
      ],
      parameters: ours(Type.Object(agent ? { id: current ? Type.Optional(id) : id } : {}, { additionalProperties: false })),
      outputSchema: Type.Object({ path: Type.String(), count: Type.Integer() }),
      async execute(call, args, signal, _update, context) {
        const { id } = args as { id?: string };
        const read = id === undefined ? current : agent;
        if (!read) throw Error('History unavailable.');
        const owner = parents.get(call);
        const structuredContent = await read(id ?? owner ?? '', context, signal);
        signal?.throwIfAborted();
        pi.events.emit('bitter-pi:history:exported', {
          sessionId: manager.getSessionId(), source: id === undefined ? 'current' : 'agent', count: structuredContent.count,
        });
        const content = owner ? [] : [{ type: 'text' as const, text: JSON.stringify(structuredContent) }];
        return { content, details: {}, structuredContent };
      },
    });
  }
  register();
}
