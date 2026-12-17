import { setImmediate } from 'node:timers/promises';
import type { SessionEntry } from '@earendil-works/pi-coding-agent';
import { messageRows } from './pi-transcript.mjs';

export const transcriptDescription = 'Read-only JSONL, oldest first, including entries from before compaction. Returns the file path and row count. ' +
  'Each row has id, timestamp and role. Roles user, assistant and custom carry text; bashExecution includes command and output text. ' +
  'Tool calls are separate toolCall rows (tool, arguments), linked by callId to toolResult rows (tool, text, error).';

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
    for (const row of messageRows(entry, 'branch', entry.id)) {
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
