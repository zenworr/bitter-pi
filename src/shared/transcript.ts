import { setImmediate } from 'node:timers/promises';
import type { SessionEntry } from '@earendil-works/pi-coding-agent';
import { messageRows } from './pi-transcript.mjs';

export const transcriptDescription = 'Read-only JSONL path and row count, oldest first, including pre-compaction entries. ' +
  'Rows have id, timestamp and role. Messages contain text. A callId links toolCall (tool, arguments) to toolResult (tool, text, error). ' +
  'Tool results may include nestedCalls (calls with status and recorded arguments; complete: false if partial). ' +
  'Incomplete replies have stopReason (error, aborted or length) and any errorMessage. ' +
  'Also includes bashExecution (command, text), branchSummary (text) and compaction (method: native or text, tokensBefore).';

export async function* transcript(entries: Iterable<SessionEntry>, stats: { count: number }, signal: AbortSignal) {
  // FileHandle.writeFile consumes each chunk before asking for the next.
  // A warm history export often appends only the last tool call.
  const buffer = Buffer.allocUnsafe(Array.isArray(entries) && entries.length < 16 ? 8192 : 512 * 1024);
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
