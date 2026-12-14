import { basename } from 'node:path';

export function session(header, path = '') {
  const meta = header?.type === 'session_meta' ? (header.payload ?? {}) : {};
  if (
    meta.thread_source?.toLowerCase?.() === 'subagent' ||
    meta.source === 'subagent' ||
    meta.source?.subagent != null
  )
    return null;
  return [meta.id, meta.session_id].find((id) => typeof id === 'string' && id) ?? basename(path, '.jsonl');
}

// Codex records harness input as user messages. Only unwrap leading envelopes;
// the same text quoted inside a real question is part of the conversation.
const envelope =
  /^(?:# AGENTS\.md instructions(?: for [^\n]+)?\r?\n+\s*<INSTRUCTIONS>[\s\S]*?<\/INSTRUCTIONS>|<(environment_context|skill|turn_aborted|subagent_notification|system-reminder|memory-context|hermes-memory|blackhole-memory)>[\s\S]*?<\/\1>)(?:\r?\n)*/;
function userText(text) {
  while (envelope.test(text)) text = text.replace(envelope, '');
  return text;
}

function prose(block) {
  if (typeof block === 'string') return block;
  if (['text', 'input_text', 'output_text', 'markdown'].includes(block?.type)) return block.text;
}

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

export function* rows(entries, full = false) {
  const seen = new Set(),
    tools = full ? new Map() : null;
  let line = 0;
  for (const record of entries) {
    line++;
    // event_msg mirrors response_item; compacted records may replay earlier turns.
    if (record?.type !== 'response_item' || !record.payload) continue;
    const item = record.payload;
    const message = item.type === 'message';
    const { role, content } = item;
    if (message ? role !== 'user' && role !== 'assistant' : !full) continue;
    const native = item.id ?? record.id;
    const id = native ?? `line:${line}`;
    const timestamp = record.timestamp ?? entries[0]?.timestamp ?? entries[0]?.payload?.timestamp ?? null;
    const parentId = item.parent_id ?? item.parentId;
    const base = { id, timestamp, ...(parentId && { parentId }) };
    const parts = !message ? [item] : Array.isArray(content) ? content : [content];
    for (const [index, block] of parts.entries()) {
      const key = parts.length === 1 ? base : { ...base, id: `${id}:${index + 1}` };
      let text = message ? prose(block) : undefined;
      if (typeof text !== 'string') {
        if (full && block) {
          const row = toolRow(key, block, tools);
          if (!row) continue;
          const identity = row.callId && `${row.role}:${row.callId}`;
          if (identity && seen.has(identity)) continue;
          if (identity) seen.add(identity);
          yield row;
        }
        continue;
      }
      if (role === 'user') text = userText(text);
      if (!text.trim()) continue;
      const identity =
        native != null ? `${role}:${key.id}` : record.timestamp && `${timestamp}:${role}:${index}:${text}`;
      if (identity && seen.has(identity)) continue;
      if (identity) seen.add(identity);
      yield { ...key, role, text };
    }
  }
}
