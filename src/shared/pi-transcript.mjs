/** @import { Entry, Row } from '../archive/types.ts' */

/** @param {unknown} content */
function contentText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  if (content.length === 1 && content[0]?.type === 'text' && typeof content[0].text === 'string')
    return content[0].text;
  return content
    .filter((b) => b?.type === 'text' && typeof b.text === 'string')
    .map((b) => b.text)
    .join('\n');
}

// Whitelist model-visible fields; never spread a raw Pi entry or provider block.
// Branch history retains empty messages. Archive omits blank prose and
// exports tools and compaction boundaries only for a single session.
/** @param {Entry} e @param {'branch' | 'session' | 'prose'} mode @param {string} id @returns {Generator<Row>} */
export function* messageRows(e, mode, id) {
  const branch = mode === 'branch';
  const full = mode !== 'prose';
  const { timestamp = null } = e;
  if (full && e.type === 'compaction') {
    const { details, tokensBefore } = e;
    if (typeof tokensBefore !== 'number' || !Number.isFinite(tokensBefore) || tokensBefore < 0) return;
    const native = details && typeof details === 'object' && 'native' in details &&
      typeof details.native === 'string' && details.native.length > 0;
    yield { id, timestamp, role: 'compaction', method: native ? 'native' : 'text', tokensBefore };
    return;
  }
  if (full && e.type === 'custom_message' && e.display) {
    const text = contentText(e.content);
    if (branch || text) yield { id, timestamp, role: 'custom', text };
  }
  if (e.type !== 'message' || !e.message) return;
  const { role, content } = e.message;
  if (role === 'user') {
    const text = contentText(content);
    if (branch || text.trim()) yield { id, timestamp, role, text };
  } else if (role === 'assistant') {
    if (typeof content === 'string' && (branch || content.trim())) yield { id, timestamp, role, text: content };
    if (!Array.isArray(content)) return;
    for (let i = 0; i < content.length; i++) {
      const block = content[i];
      const key = content.length === 1 ? id : id + ':' + (i + 1);
      if (block?.type === 'text' && typeof block.text === 'string' && (branch || block.text.trim())) {
        yield { id: key, timestamp, role, text: block.text };
      } else if (full && block?.type === 'toolCall') {
        yield {
          id: key,
          timestamp,
          role: 'toolCall',
          tool: block.name,
          namespace: block.namespace,
          callId: block.id,
          arguments: block.arguments,
          argumentsError: block.argumentsError,
        };
      }
    }
  } else if (full && role === 'toolResult') {
    const { toolName, toolCallId, isError } = e.message;
    yield {
      id,
      timestamp,
      role,
      tool: toolName,
      callId: toolCallId,
      error: isError,
      text: contentText(content),
    };
  } else if (full && role === 'bashExecution' && !e.message.excludeFromContext) {
    const { command, output, exitCode, cancelled, truncated } = e.message;
    yield { id, timestamp, role, command, text: output, exitCode, cancelled, truncated };
  }
}
