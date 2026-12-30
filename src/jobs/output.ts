import { openSync, readSync, closeSync } from 'node:fs';
import { DEFAULT_MAX_BYTES, DEFAULT_MAX_LINES, truncateTail } from '@earendil-works/pi-coding-agent';
import type { JobOutput } from './types.ts';

// The full stream lives on disk. Keep only enough recent bytes for a Pi result.
const TAIL_BYTES = 4 * DEFAULT_MAX_BYTES;

function appendTail(j: JobOutput, chunk: Buffer) {
  // Grow on demand, then overwrite a fixed ring. Never recopy a full tail for
  // every progress line. Absolute byte offsets double as ring positions.
  const end = j.bytes + chunk.length;
  if (j.tail.length < TAIL_BYTES && end > j.tail.length) {
    const next = Buffer.allocUnsafe(Math.min(TAIL_BYTES, Math.max(end, 2 * j.tail.length)));
    if (chunk.length < TAIL_BYTES) j.tail.copy(next, 0, 0, j.bytes);
    j.tail = next;
  }
  j.bytes = end;
  if (chunk.length > TAIL_BYTES) chunk = chunk.subarray(-TAIL_BYTES);
  const start = (end - chunk.length) % TAIL_BYTES;
  const written = chunk.copy(j.tail, start);
  if (written < chunk.length) chunk.copy(j.tail, 0, written);
}

// The slice may start inside a UTF-8 character.
function decode(buf: Buffer) {
  let i = 0;
  while (i < buf.length && (buf[i] & 0xc0) === 0x80) i++;
  return buf.toString('utf8', i);
}

// When the last full page of lines fits, Pi returns those lines joined by LF.
// Avoid splitting up to 200k lines. Leave byte cuts and partial lines to Pi.
function truncate(buf: Buffer) {
  const end = buf.length - (buf.at(-1) === 10 ? 1 : 0);
  const floor = Math.max(0, end - DEFAULT_MAX_BYTES - 1);
  if (end > DEFAULT_MAX_LINES && buf.includes(10, floor)) {
    let left = DEFAULT_MAX_LINES;
    for (let k = end - 1; k >= floor; k--) {
      if (buf[k] !== 10 || --left) continue;
      const content = buf.toString('utf8', k + 1, end);
      if (Buffer.byteLength(content) <= DEFAULT_MAX_BYTES) return { content, truncated: true };
      break; // Invalid UTF-8 expanded during decoding.
    }
  }
  return truncateTail(decode(buf));
}

function suffix(j: JobOutput, length: number, fd?: number) {
  function read(n: number) {
    const offset = j.bytes - n;
    if (fd === undefined) {
      const start = offset % TAIL_BYTES, stop = start + n;
      return stop <= TAIL_BYTES ? j.tail.subarray(start, stop)
        : Buffer.concat([j.tail.subarray(start), j.tail.subarray(0, stop - TAIL_BYTES)]);
    }
    const data = Buffer.allocUnsafe(n);
    if (readSync(fd, data, 0, n, offset) !== n) throw Error('The output file is shorter than expected');
    return data;
  }
  // Start at an unambiguous nonblank character outside Pi's byte window.
  // Leave room for an incomplete code point and terminal LF. Without such a
  // boundary an earlier nonblank can affect Pi's partial-line decision.
  const n = DEFAULT_MAX_BYTES + 64;
  if (length > n) {
    const data = read(n);
    for (let i = 0; i < 60; i++) if (data[i] > 32 && data[i] < 128) return data.subarray(i);
  }
  return read(length);
}

function readOutput(j: JobOutput, from: number = 0) {
  const tailStart = Math.max(0, j.bytes - TAIL_BYTES);
  const length = j.bytes - Math.max(from, tailStart);
  // Finished jobs release their ring. Read the bounded suffix only on explicit
  // collection or inspection, never to populate the process table.
  let slice, fileError = j.fileError;
  if (!j.tail.length && j.file && j.bytes) {
    let fd;
    try {
      fd = openSync(j.file, 'r');
      slice = suffix(j, length, fd);
    } catch (e) {
      // Collection can fail independently of capture. Keep ownership for later reads and cleanup.
      fileError = String(e);
      slice = Buffer.alloc(0);
    } finally { if (fd !== undefined) closeSync(fd); }
  } else slice = suffix(j, length);
  // Show only complete trailing characters while a write is in progress.
  let i = slice.length - 1;
  while (i >= 0 && i >= slice.length - 4 && (slice[i] & 0xc0) === 0x80) i--;
  const lead = slice[i];
  const need = lead >= 0xf0 ? 4 : lead >= 0xe0 ? 3 : lead >= 0xc0 ? 2 : 1;
  const end = i >= 0 && i + need > slice.length ? i : slice.length;
  const t = truncate(slice.subarray(0, end));
  return {
    output: t.content,
    ...(t.truncated || from < tailStart ? { truncated: true } : {}),
    ...(j.file ? { outputFile: j.file } : {}),
    ...(fileError ? { outputFileError: fileError } : {}),
    outputIncomplete: j.incomplete,
  };
}

function prefix(text: string, n: number) {
  const b = Buffer.from(text.slice(0, n));
  let end = Math.min(b.length, n);
  while (end > 0 && (b[end] & 0xc0) === 0x80) end--;
  return b.toString('utf8', 0, end);
}

const size = (value: unknown) => Buffer.byteLength(JSON.stringify(value));

// Reserve the single-result wait envelope (timeout is the longest event name).
const ROW_BYTES = DEFAULT_MAX_BYTES - size({ event: 'timeout', results: [] });

function capResult<T extends {name?: string, output?: string, truncated?: boolean}>(value: T) {
  if (size(value) <= ROW_BYTES) return value;
  value = { ...value };
  if (value.name && Buffer.byteLength(value.name) > 200) {
    value.name = prefix(value.name, 200) + '…';
    if (size(value) <= ROW_BYTES) return value;
  }
  if (!value.output) return value;
  value.truncated = true;
  let over = size(value) - ROW_BYTES;
  const bytes = Buffer.from(value.output);
  // Count each removed UTF-8 byte at its JSON cost. Controls use either a
  // two-byte escape (\b, \t, \n, \f, \r) or six bytes (\u00xx).
  let start = 0;
  while (over > 0 && start < bytes.length) {
    const b = bytes[start++];
    if (b < 32) over -= b === 8 || b === 9 || b === 10 || b === 12 || b === 13 ? 2 : 6;
    else over -= b === 34 || b === 92 ? 2 : 1;
  }
  value.output = decode(bytes.subarray(start));
  return value;
}

export {
  DEFAULT_MAX_BYTES, DEFAULT_MAX_LINES, TAIL_BYTES, appendTail, readOutput, capResult,
};
