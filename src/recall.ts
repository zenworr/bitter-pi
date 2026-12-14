import { defineTool, type ExtensionContext } from '@earendil-works/pi-coding-agent';
import { Type, type Static } from 'typebox';

// Walk only as far back as needed. Pi's getBranch() materializes the entire path.
export function* ancestors(sm: ExtensionContext['sessionManager']) {
  for (let e = sm.getLeafEntry(); e; e = e.parentId ? sm.getEntry(e.parentId) : undefined) yield e;
}

const parameters = Type.Object({
  query: Type.Optional(Type.String({ maxLength: 512 })),
  regex: Type.Optional(Type.String({ maxLength: 512 })),
  id: Type.Optional(Type.String()),
  path: Type.Optional(Type.String({ description: 'File path substring. Can be used alone.' })),
  page: Type.Optional(Type.Integer({ minimum: 1 })),
});
export type RecallArgs = Static<typeof parameters>;

export const recall = defineTool({
  name: 'recall',
  label: 'Recall',
  promptSnippet: 'Search compacted conversation, tool output and recorded file changes',
  promptGuidelines: [
    'Use recall to check earlier requirements, decisions and results before guessing or repeating work. Search by query, then expand by id.',
  ],
  description:
    'Search this branch’s compacted history by query (phrase first, then all words) or JavaScript regex, ignoring case. Expand a returned id or tool call ID. Use path for recorded writes/edits, not live files. Both hits and full text support page (from 1).',
  parameters,
  async execute(_call, args, signal, _update, ctx) {
    const { search } = await import('./search.ts');
    const text = await search(ancestors(ctx.sessionManager), args, signal);
    return { content: [{ type: 'text', text }], details: {} };
  },
});
