import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { contentText } from '@earendil-works/pi-ai';
import { defineTool, truncateHead, type ExtensionContext } from '@earendil-works/pi-coding-agent';
import { Type } from 'typebox';

// Walk only as far back as needed. Pi's getBranch() materializes the entire path.
export function* ancestors(sm: ExtensionContext['sessionManager']) {
  for (let e = sm.getLeafEntry(); e; e = e.parentId ? sm.getEntry(e.parentId) : undefined) yield e;
}

const reply = (text: string) => ({ content: [{ type: 'text' as const, text }], details: {} });

export const recall = defineTool({
  name: 'recall',
  label: 'Recall',
  promptSnippet: 'Recover earlier messages and tool output from compacted history',
  promptGuidelines: [
    'Use recall when exact details from compacted history are needed. Search by text or tool name, then retrieve specific entries by ID.',
  ],
  description:
    'Retrieve compacted user/assistant text or tool output on this branch by entry or tool call id, or search by text or tool name (newest match first).',
  parameters: Type.Object({ id: Type.Optional(Type.String()), query: Type.Optional(Type.String()) }),
  async execute(_call, { id, query }, signal, _update, ctx) {
    const needle = query?.trim().toLowerCase();
    if (Boolean(id) === Boolean(needle)) throw new Error('Provide either id or query.');
    const edited = new Set<string>();
    const matches: string[] = [];
    let body = '',
      boundary: string | undefined,
      covered = false,
      i = 0;
    for (const e of ancestors(ctx.sessionManager)) {
      if (++i % 128 === 0) await setImmediate(undefined, { signal });
      if (e.type === 'context_edit') edited.add(e.targetId);
      if (e.type === 'compaction') boundary ??= e.firstKeptEntryId;
      if (!covered) {
        covered = e.id === boundary;
        continue;
      }
      if (e.type !== 'message' || edited.has(e.id)) continue;
      const m = e.message;
      if (m.role !== 'assistant' && m.role !== 'user' && m.role !== 'toolResult') continue;
      if (id && e.id !== id && !(m.role === 'toolResult' && m.toolCallId === id)) continue;
      const label = m.role === 'toolResult' ? m.toolName : m.role;
      const { content } = m;
      // A typical tool result is one text block. Don't allocate arrays for each search candidate.
      const text =
        typeof content !== 'string' && content.length === 1 && content[0].type === 'text'
          ? content[0].text
          : contentText(content);
      if (!text || (needle && !label.toLowerCase().includes(needle) && !text.toLowerCase().includes(needle)))
        continue;
      if (!matches.length) body = text;
      matches.push(`${e.id} ${label}`);
      if (id || matches.length === 6) break;
    }
    if (!boundary) return reply('Nothing compacted yet.');
    if (!matches.length) return reply('No matching compacted text.');
    const preview = truncateHead(body);
    let header = `[${matches.join(' | ')}]`;
    if (preview.truncated) {
      const path = join(await mkdtemp(join(tmpdir(), 'pi-recall-')), 'result.txt');
      await writeFile(path, body, { mode: 0o600 });
      header += ` Full text: ${path}`;
    }
    return reply(`${header}\n${preview.content}`);
  },
});
