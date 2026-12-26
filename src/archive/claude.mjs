import { basename } from 'node:path';

/** @import { Entry, Row } from './types.ts' */

/** @param {Entry} header */
export function session(header, path = '') {
  const file = basename(path, '.jsonl');
  if (header?.isSidechain || (header?.agentId && file.startsWith('agent-'))) return null;
  // Queue operations and file snapshots can precede the first message.
  return typeof header?.sessionId === 'string' && header.sessionId ? header.sessionId : file || null;
}

/** @param {unknown} content */
function resultText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((b) => b?.type === 'text' && typeof b.text === 'string')
    .map((b) => b.text)
    .join('\n');
}

/** @param {Iterable<Entry | null>} entries @returns {Generator<Row>} */
export function* rows(entries, full = false) {
  /** @type {Map<string | undefined, string | undefined> | null} */
  const tools = full ? new Map() : null;
  let line = 0, first;
  for (const e of entries) {
    if (++line === 1) first = e;
    if (!e || e.isSidechain || e.agentId || e.isMeta || e.isCompactSummary || e.isApiErrorMessage) continue;
    if (e.message?.model === '<synthetic>') continue;
    const role = e.message?.role;
    if ((role !== 'user' && role !== 'assistant') || e.type !== role) continue;
    const {
      uuid = 'line:' + line,
      parentUuid: parentId,
      timestamp = first?.timestamp ?? null,
    } = e;
    // Leave cwd absent when unknown so the session fallback still applies.
    const origin = typeof e.cwd === 'string' && e.cwd ? { parentId, timestamp, cwd: e.cwd } : { parentId, timestamp };
    const content = e.message?.content;
    const blocks = typeof content === 'string' ? [{ type: 'text', text: content }] : content;
    if (!Array.isArray(blocks)) continue;
    for (const [i, b] of blocks.entries()) {
      const id = blocks.length === 1 ? uuid : uuid + ':' + (i + 1);
      if (b?.type === 'text' && typeof b.text === 'string') {
        const { text } = b;
        if (text.trim()) yield { id, ...origin, role, text };
      } else if (tools && role === 'assistant' && b?.type === 'tool_use') {
        if (b.id) tools.set(b.id, b.name);
        yield { id, ...origin, role: 'toolCall', tool: b.name, callId: b.id, arguments: b.input };
      } else if (tools && role === 'user' && b?.type === 'tool_result') {
        yield {
          id,
          ...origin,
          role: 'toolResult',
          tool: tools.get(b.tool_use_id),
          callId: b.tool_use_id,
          error: b.is_error ?? false,
          text: resultText(b.content),
        };
      }
    }
  }
}
