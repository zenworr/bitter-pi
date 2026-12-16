import { setImmediate } from 'node:timers/promises';
import { contentText } from '@earendil-works/pi-ai';
import type { SessionEntry } from '@earendil-works/pi-coding-agent';

export const transcriptDescription = 'Read-only JSONL, oldest first, including entries from before compaction. Returns the file path and row count. ' +
  'Each row has id, timestamp and role. Roles user, assistant and custom carry text; bashExecution includes command and output text. ' +
  'Tool calls are separate toolCall rows (tool, arguments), linked by callId to toolResult rows (tool, text, error).';

// Model-visible arguments are data. Never spread a raw Pi entry or provider block into a row.
function* records(e: SessionEntry) {
  const { id, timestamp } = e;
  if (e.type === 'custom_message' && e.display)
    yield { id, timestamp, role: 'custom', text: contentText(e.content) };
  if (e.type !== 'message') return;
  const m = e.message,
    role = m.role;
  if (role === 'assistant') {
    for (const [i, block] of m.content.entries()) {
      const key = m.content.length === 1 ? id : `${id}:${i + 1}`;
      if (block.type === 'text') yield { id: key, timestamp, role, text: block.text };
      if (block.type === 'toolCall')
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
  } else if (role === 'user') yield { id, timestamp, role, text: contentText(m.content) };
  else if (role === 'toolResult') {
    const text =
      m.content.length === 1 && m.content[0].type === 'text' ? m.content[0].text : contentText(m.content);
    yield { id, timestamp, role, tool: m.toolName, callId: m.toolCallId, error: m.isError, text };
  } else if (role === 'bashExecution' && !m.excludeFromContext)
    yield {
      id,
      timestamp,
      role,
      command: m.command,
      text: m.output,
      exitCode: m.exitCode,
      cancelled: m.cancelled,
      truncated: m.truncated,
    };
}

export async function* transcript(entries: Iterable<SessionEntry>, stats: { count: number }, signal: AbortSignal) {
  // FileHandle.writeFile consumes each chunk before asking for the next.
  const buffer = Buffer.allocUnsafe(512 * 1024);
  let used = 0;
  let start = performance.now();
  for (const entry of entries) {
    if (performance.now() - start > 3) {
      await setImmediate(undefined, { signal });
      start = performance.now();
    }
    for (const row of records(entry)) {
      const line = JSON.stringify(row);
      stats.count++;
      // Reserve up to three UTF-8 bytes per UTF-16 code unit, plus the newline.
      if (used + 3 * line.length + 1 > buffer.length) {
        if (used) yield buffer.subarray(0, used);
        used = 0;
        if (Buffer.byteLength(line) >= buffer.length) {
          yield Buffer.from(line + '\n');
          continue;
        }
      }
      used += buffer.write(line, used);
      buffer[used++] = 10;
    }
  }
  if (used) yield buffer.subarray(0, used);
}
