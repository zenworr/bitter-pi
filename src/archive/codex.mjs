import { basename } from 'node:path';

/** @import { Base, Entry, Item, Row } from './types.ts' */

/** @param {Entry} header */
export function session(header, path = '') {
  /** @type {Partial<Entry['payload']>} */
  const meta = header?.type === 'session_meta' ? (header.payload ?? {}) : {};
  if (
    meta.thread_source?.toLowerCase?.() === 'subagent' ||
    meta.source === 'subagent' ||
    (typeof meta.source === 'object' && meta.source?.subagent != null)
  )
    return null;
  return [meta.id, meta.session_id].find((id) => typeof id === 'string' && id) ?? basename(path, '.jsonl');
}

/** @param {string | Item | undefined} block */
function prose(block) {
  if (typeof block === 'string') return block;
  if (block && ['text', 'input_text', 'output_text', 'markdown'].includes(block.type)) return block.text;
}

/** @param {Base} base @param {Item} item @param {Map<string | undefined, string>} tools @returns {Row | undefined} */
function toolRow(base, item, tools) {
  const callId = item.call_id ?? item.tool_use_id ?? item.id;
  if (
    ['function_call_output', 'custom_tool_call_output', 'tool_result', 'tool_search_output'].includes(
      item.type,
    )
  ) {
    const output = item.output ?? item.content ?? item.tools;
    const text =
      Array.isArray(output) && item.type !== 'tool_search_output'
        ? output
            .map(prose)
            .filter((t) => typeof t === 'string')
            .join('\n')
        : typeof output === 'string'
          ? output
          : JSON.stringify(output);
    return {
      ...base,
      role: 'toolResult',
      tool: item.name ?? tools.get(callId),
      callId,
      text,
      error: item.is_error ?? item.status === 'failed',
    };
  }
  if (
    ![
      'function_call',
      'custom_tool_call',
      'local_shell_call',
      'web_search_call',
      'tool_call',
      'tool_use',
      'tool_search_call',
    ].includes(item.type)
  )
    return;
  const tool = item.name ?? item.tool_name ?? item.function?.name ?? item.type;
  let args = item.arguments ?? item.input ?? item.parameters ?? item.action ?? item.function?.arguments;
  if (typeof args === 'string' && item.type !== 'custom_tool_call') {
    try {
      args = JSON.parse(args);
    } catch {
      /* Preserve incomplete arguments verbatim. */
    }
  }
  if (callId) tools.set(callId, tool);
  return { ...base, role: 'toolCall', tool, callId, arguments: args };
}

/** @param {Iterable<Entry | null>} entries @returns {Generator<Row>} */
export function* rows(entries, full = false) {
  /** @type {Map<string | undefined, string> | null} */
  const tools = full ? new Map() : null;
  let line = 0, first;
  for (const record of entries) {
    if (++line === 1) first = record;
    // event_msg mirrors response_item; compacted records may replay earlier turns.
    if (record?.type !== 'response_item' || !record.payload) continue;
    const item = record.payload;
    const message = item.type === 'message';
    const { role, content } = item;
    if (message ? role !== 'user' && role !== 'assistant' : !full) continue;
    const id = item.id ?? record.id ?? `line:${line}`;
    const timestamp = record.timestamp ?? first?.timestamp ?? first?.payload?.timestamp ?? null;
    const parentId = item.parent_id ?? item.parentId;
    const base = { id, timestamp, ...(parentId && { parentId }) };
    const parts = !message ? [item] : Array.isArray(content) ? content : [content];
    for (const [index, block] of parts.entries()) {
      const key = parts.length === 1 ? base : { ...base, id: `${id}:${index + 1}` };
      const text = message ? prose(block) : undefined;
      if (typeof text === 'string') {
        if (role && text.trim()) yield { ...key, role, text };
      } else if (tools && block && typeof block !== 'string') {
        const row = toolRow(key, block, tools);
        if (row) yield row;
      }
    }
  }
}
