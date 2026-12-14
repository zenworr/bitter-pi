import { basename } from 'node:path';

export function session(header, path = '') {
  const file = basename(path, '.jsonl');
  if (header?.isSidechain || (header?.agentId && file.startsWith('agent-'))) return null;
  // Queue operations and file snapshots can precede the first message.
  return typeof header?.sessionId === 'string' && header.sessionId ? header.sessionId : file || null;
}

function userText(text) {
  if (!text.startsWith('<')) return text;
  return text.replace(
    /^(?:<(system-reminder|local-command-caveat|local-command-stdout|local-command-stderr|task-notification)>[\s\S]*?<\/\1>\n*)+/,
    '',
  );
}

function resultText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((b) => b?.type === 'text' && typeof b.text === 'string')
    .map((b) => b.text)
    .join('\n');
}

export function* rows(entries, full = false) {
  const tools = full ? new Map() : null;
  for (const [index, e] of entries.entries()) {
    if (!e || e.isSidechain || e.isMeta || e.isCompactSummary || e.isApiErrorMessage) continue;
    if (e.message?.model === '<synthetic>') continue;
    const role = e.message?.role;
    if ((role !== 'user' && role !== 'assistant') || e.type !== role) continue;
    const {
      uuid = 'line:' + (index + 1),
      parentUuid: parentId,
      timestamp = entries[0]?.timestamp ?? null,
    } = e;
    const content = e.message.content;
    const blocks = typeof content === 'string' ? [{ type: 'text', text: content }] : content;
    if (!Array.isArray(blocks)) continue;
    for (const [i, b] of blocks.entries()) {
      const id = blocks.length === 1 ? uuid : uuid + ':' + (i + 1);
      if (b?.type === 'text' && typeof b.text === 'string') {
        const text = role === 'user' ? userText(b.text) : b.text;
        if (text.trim()) yield { id, parentId, timestamp, role, text };
      } else if (full && role === 'assistant' && b?.type === 'tool_use') {
        if (b.id) tools.set(b.id, b.name);
        yield { id, parentId, timestamp, role: 'toolCall', tool: b.name, callId: b.id, arguments: b.input };
      } else if (full && role === 'user' && b?.type === 'tool_result') {
        yield {
          id,
          parentId,
          timestamp,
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
