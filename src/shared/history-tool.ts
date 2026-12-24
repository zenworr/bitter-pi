import { Type } from 'typebox';
import { ours } from './loadout.ts';
import type { ExtensionAPI, ExtensionContext, ExtensionToolContext } from '@earendil-works/pi-coding-agent';
import { transcriptCard } from './activity.ts';
import { branchHistory } from './history-note.ts';
import { transcriptDescription } from './transcript.ts';

// The enclosing script ID for this branch (empty for a run-scoped call), or the selected agent ID.
type Read = (ref: string, ctx: ExtensionToolContext, signal?: AbortSignal) => Promise<{ path: string; count: number }>;
type Sources = { current?: Read; owner?: (parent?: string) => string | null; agent?: Read; shared?: boolean };

export const ambiguous = 'History cannot tell which Code Mode script requested the export. A tool call ID is missing or repeated. Retry after the tools finish.';

// Only the first contributor registers the tool. A later one updates the
// definition through the same Pi extension, not a competing registration.
export function registerHistory(pi: ExtensionAPI, ctx: ExtensionContext, source: Sources) {
  const key = 'bitter-pi:history';
  const manager = ctx.sessionManager;
  const request = { manager, source, joined: false };
  pi.events.emit(key, request);
  if (request.joined) return;
  // Pi passes the same validated input to execute. IDs can collide even
  // between parallel calls; only a Code Mode parent owns a script snapshot.
  const nested = new WeakMap<object, string | null>();
  pi.on('tool_call', e => {
    if (e.toolName !== 'history') return;
    const parent = e.parentToolCallId;
    const owner = source.owner && e.input.id === undefined ? source.owner(parent) : parent;
    // Reject only in our execute: an SDK override can have the same tool name.
    if (owner === null) nested.set(e.input, null);
    else if (parent !== undefined) nested.set(e.input, owner ?? '');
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
      current ? branchHistory : 'Export a conversation transcript by ID.',
      current && agent && 'An id selects a different transcript.',
      transcriptDescription,
      'Path expires at run end.',
      current && 'In Code Mode, the current branch transcript expires at script end.',
      current && 'A direct refresh can extend or replace the file.',
    ]
      .filter(Boolean)
      .join(' ');
    pi.registerTool({
      ...transcriptCard('History'),
      name: 'history',
      label: 'History',
      description,
      parameters: ours(Type.Object(agent ? { id: current ? Type.Optional(id) : id } : {}, { additionalProperties: false })),
      outputSchema: Type.Object({ path: Type.String(), count: Type.Integer() }),
      async execute(_call, args, signal, _update, context) {
        const { id } = args as { id?: string };
        const read = id === undefined ? current : agent;
        if (!read) throw Error(id === undefined
          ? 'History cannot export the current conversation in this session.'
          : 'History cannot export subagent conversations in this session.');
        const owner = nested.get(args);
        nested.delete(args);
        if (owner === null) throw Error(ambiguous);
        const structuredContent = await read(id ?? owner ?? '', context, signal);
        signal?.throwIfAborted();
        pi.events.emit('bitter-pi:history:exported', {
          sessionId: manager.getSessionId(), source: id === undefined ? 'current' : 'agent', count: structuredContent.count,
        });
        const content = owner !== undefined ? [] : [{ type: 'text' as const, text: JSON.stringify(structuredContent) }];
        return { content, details: {}, structuredContent };
      },
    });
  }
  register();
}
