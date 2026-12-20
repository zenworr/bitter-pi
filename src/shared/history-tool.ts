import { Type } from 'typebox';
import type { ExtensionAPI, ExtensionContext, ExtensionToolContext } from '@earendil-works/pi-coding-agent';
import { transcriptCard } from './activity.ts';
import { transcriptDescription } from './transcript.ts';

type Read = (ref: string, ctx: ExtensionToolContext, signal?: AbortSignal) => Promise<{ path: string; count: number }>;
type Sources = { current?: Read; agent?: Read };

// Only the first contributor registers the tool. A later one updates the
// definition through the same Pi extension, not a competing registration.
export function registerHistory(pi: ExtensionAPI, ctx: ExtensionContext, source: Sources) {
  const key = 'bitter-pi:history';
  const manager = ctx.sessionManager;
  const request = { manager, source, joined: false };
  pi.events.emit(key, request);
  if (request.joined) return;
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
      description: 'ID of an agent you control, or your parent’s ID for a snapshot shared at launch.',
    });
    const description = [
      current && 'Transcript of the current branch.',
      agent && 'Pass an ID for an agent transcript or a shared parent snapshot.',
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
        'The path returned by history expires at the end of the run (in Code Mode, the current branch file expires at script end).',
      ],
      parameters: Type.Object(agent ? { id: current ? Type.Optional(id) : id } : {}, { additionalProperties: false }),
      outputSchema: Type.Object({ path: Type.String(), count: Type.Integer() }),
      async execute(call, args, signal, _update, context) {
        const { id } = args as { id?: string };
        const read = id === undefined ? current : agent;
        if (!read) throw Error('History unavailable.');
        const structuredContent = await read(id ?? call, context, signal);
        const content = call.includes('/') ? [] : [{ type: 'text' as const, text: JSON.stringify(structuredContent) }];
        return { content, details: {}, structuredContent };
      },
    });
  }
  register();
}
