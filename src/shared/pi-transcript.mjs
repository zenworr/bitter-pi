/** @import { Block, Entry, Row } from '../archive/types.ts' */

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

// Whitelist transcript fields; never spread a raw Pi entry or provider block.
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
  if (full && (e.type === 'custom_message' || (e.type === 'message' && e.message?.role === 'custom'))) {
    const custom = e.type === 'custom_message' ? e : e.message;
    if (!custom?.display) return;
    const text = contentText(custom.content);
    if (branch || text) yield { id, timestamp, role: 'custom', text };
  }
  if (full && e.type === 'branch_summary' && typeof e.summary === 'string' && e.summary) {
    yield { id, timestamp, role: 'branchSummary', text: e.summary };
  }
  if (e.type !== 'message' || !e.message) return;
  const { role, content } = e.message;
  if (role === 'user') {
    const text = contentText(content);
    if (branch || text.trim()) yield { id, timestamp, role, text };
  } else if (role === 'assistant') {
    const { stopReason, errorMessage } = e.message;
    const incomplete = stopReason === 'error' || stopReason === 'aborted' || stopReason === 'length';
    /** @type {Block[]} */
    const blocks = typeof content === 'string' ? [{ type: 'text', text: content }] : Array.isArray(content) ? content : [];
    // Hold only the last visible block of an incomplete reply for its error text.
    /** @type {Row | undefined} */
    let last;
    for (let i = 0; i < blocks.length; i++) {
      const block = blocks[i];
      const key = blocks.length === 1 ? id : id + ':' + (i + 1);
      /** @type {Row} */
      let row;
      if (block?.type === 'text' && typeof block.text === 'string' && (branch || block.text.trim())) {
        row = { id: key, timestamp, role, text: block.text };
      } else if (full && block?.type === 'toolCall') {
        row = {
          id: key,
          timestamp,
          role: 'toolCall',
          tool: block.name,
          namespace: block.namespace,
          callId: block.id,
          arguments: block.arguments,
          argumentsError: block.argumentsError,
        };
      } else continue;
      if (incomplete) row.stopReason = stopReason;
      if (full && incomplete) {
        if (last) yield last;
        last = row;
      } else yield row;
    }
    if (full && incomplete) {
      last ??= { id, timestamp, role, text: '', stopReason };
      if (typeof errorMessage === 'string') last.errorMessage = errorMessage;
      yield last;
    }
  } else if (full && role === 'toolResult') {
    const { toolName, toolCallId, isError, nestedCalls } = e.message;
    /** @type {Row} */
    const row = {
      id,
      timestamp,
      role,
      tool: toolName,
      callId: toolCallId,
      error: isError,
      text: contentText(content),
    };
    // Computed arguments can contain values the outer tool never printed. Keep them out of Archive.
    if (branch && Array.isArray(nestedCalls?.calls)) {
      row.nestedCalls = {
        complete: nestedCalls.complete,
        calls: nestedCalls.calls.map(c => ({
          id: c.id, name: c.name, status: c.status, durationMs: c.durationMs,
          arguments: c.arguments, argumentsBytes: c.argumentsBytes, error: c.error,
        })),
      };
    }
    yield row;
  } else if (full && role === 'bashExecution' && !e.message.excludeFromContext) {
    const { command, output, exitCode, cancelled, truncated, fullOutputPath, fullOutputError } = e.message;
    /** @type {Row} */
    const row = { id, timestamp, role, command, text: output, exitCode, cancelled, truncated };
    if (typeof fullOutputPath === 'string') row.fullOutputPath = fullOutputPath;
    if (typeof fullOutputError === 'string') row.fullOutputError = fullOutputError;
    yield row;
  }
}
