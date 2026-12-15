import { isAscii } from 'node:buffer';

/** @import { Entry, Row } from './types.ts' */

/** @param {Entry} header */
export function session(header, path = '') {
  if (header?.type !== 'session' || typeof header.id !== 'string' || !header.id) return null;
  if (/(?:^|\/)run-\d+\/session\.jsonl$/.test(path)) return null;
  return header.id;
}

/** @param {unknown} content */
function contentText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((b) => b?.type === 'text' && typeof b.text === 'string')
    .map((b) => b.text)
    .join('\n');
}

/** @param {string | undefined} name */
export const isAgentName = (name) => /^(?:subagent-|[a-z][a-z0-9_-]*#[0-9a-f]{8}$)/i.test(name ?? '');

// JSON syntax and Pi discriminators are ASCII. Parse the entire record as
// bytes first, including discarded payloads. Decode retained non-ASCII
// records from the original UTF-8 before using any IDs, titles or text.
/** @param {Buffer} line @returns {Entry | null} */
export function prose(line) {
  /** @type {Entry} */
  const e = JSON.parse(line.toString('latin1'));
  if (e.type === 'message') {
    const m = e.message;
    if (m?.role !== 'assistant' && m?.role !== 'user') return null;
    if (Array.isArray(m.content) && !m.content.some((b) => b?.type === 'text')) return null;
  } else if (e.type !== 'session_info' && e.type !== 'context_edit') return null;
  return isAscii(line) ? e : JSON.parse(line.toString());
}

// A rename or edit can come last. Hold only projected values, keyed by
// original entry ID, not the derived block or fallback line ID.
/** @param {Iterable<Entry | null>} entries @param {boolean} full @param {(row: Row) => Row | Buffer} [encode] */
export function project(entries, full, encode = (row) => row) {
  /** @type {Set<string>} */
  const edited = new Set();
  /** @type {{ id?: string; value: Row | Buffer }[]} */
  const pending = [];
  /** @type {string | undefined} */
  let title;
  /** @type {string | undefined} */
  let parent;
  let line = 0;
  for (const e of entries) {
    if (++line === 1) parent = e?.parentSession;
    if (!e) continue;
    if (e.type === 'session_info') title = e.name;
    if (e.type === 'context_edit' && e.targetId) edited.add(e.targetId);
    for (const row of messageRows(e, line, full)) pending.push({ id: e.id, value: encode(row) });
  }
  function* visible() {
    if (parent && isAgentName(title)) return;
    for (const { id, value } of pending) if (!id || !edited.has(id)) yield value;
  }
  return { title, edited, rows: visible() };
}

/** @param {Iterable<Entry>} entries */
export function rows(entries, full = false) {
  return project(entries, full).rows;
}

/** @param {Entry} e @param {number} line @param {boolean} full @returns {Generator<Row>} */
function* messageRows(e, line, full) {
  const { id = 'line:' + line, parentId, timestamp = null } = e;
  if (full && e.type === 'custom_message' && e.display) {
    const text = contentText(e.content);
    if (text) yield { id, parentId, timestamp, role: 'custom', text };
  }
  if (e.type !== 'message' || !e.message) return;
  const { role, content } = e.message;
  if (role === 'user') {
    const text = contentText(content);
    if (text.trim()) yield { id, parentId, timestamp, role, text };
  } else if (role === 'assistant') {
    if (typeof content === 'string' && content.trim())
      yield { id, parentId, timestamp, role, text: content };
    if (!Array.isArray(content)) return;
    for (const [i, block] of content.entries()) {
      const key = content.length === 1 ? id : id + ':' + (i + 1);
      if (block?.type === 'text' && typeof block.text === 'string' && block.text.trim()) {
        yield { id: key, parentId, timestamp, role, text: block.text };
      } else if (full && block?.type === 'toolCall') {
        yield {
          id: key,
          parentId,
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
      parentId,
      timestamp,
      role,
      tool: toolName,
      callId: toolCallId,
      error: isError,
      text: contentText(content),
    };
  } else if (full && role === 'bashExecution' && !e.message.excludeFromContext) {
    const { command, output, exitCode, cancelled, truncated } = e.message;
    yield { id, parentId, timestamp, role, command, text: output, exitCode, cancelled, truncated };
  }
}
