'use strict';
const { openSync, readSync, closeSync } = require('node:fs');
const { DEFAULT_MAX_BYTES, DEFAULT_MAX_LINES, truncateTail } = require('./host.cjs');
/** @import { JobOutput } from './types.ts' */

// The full stream lives on disk. Keep only enough recent bytes for a Pi result.
const TAIL_BYTES = 4 * DEFAULT_MAX_BYTES;

/** @param {JobOutput} j @param {Buffer} chunk */
function appendTail(j, chunk) {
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
/** @param {Buffer} buf */
function decode(buf) {
  let i = 0;
  while (i < buf.length && (buf[i] & 0xc0) === 0x80) i++;
  return buf.toString('utf8', i);
}

/** @param {JobOutput} j @param {number} [from] */
function readOutput(j, from = 0) {
  const tailStart = Math.max(0, j.bytes - TAIL_BYTES);
  const first = Math.max(from, tailStart);
  const start = first % TAIL_BYTES, stop = start + (j.bytes - first);
  // Finished jobs release their ring. Read the bounded suffix only on explicit
  // collection or inspection, never to populate the process table.
  let slice;
  if (!j.tail.length && j.file && j.bytes) {
    let fd;
    try {
      fd = openSync(j.file, 'r');
      const data = Buffer.allocUnsafe(j.bytes - first);
      if (readSync(fd, data, 0, data.length, first) !== data.length) throw Error('Short job log');
      slice = data;
    } catch (e) {
      j.fileError = String(e); j.incomplete = true; j.file = undefined;
      slice = Buffer.alloc(0);
    } finally { if (fd !== undefined) closeSync(fd); }
  } else slice = stop <= TAIL_BYTES ? j.tail.subarray(start, stop)
    : Buffer.concat([j.tail.subarray(start), j.tail.subarray(0, stop - TAIL_BYTES)]);
  // Show only complete trailing characters while a write is in progress.
  let i = slice.length - 1;
  while (i >= 0 && i >= slice.length - 4 && (slice[i] & 0xc0) === 0x80) i--;
  const lead = slice[i];
  const need = lead >= 0xf0 ? 4 : lead >= 0xe0 ? 3 : lead >= 0xc0 ? 2 : 1;
  const end = i >= 0 && i + need > slice.length ? i : slice.length;
  const t = truncateTail(decode(slice.subarray(0, end)));
  return {
    output: t.content,
    ...(t.truncated || from < tailStart ? { truncated: true } : {}),
    ...(j.file ? { outputFile: j.file } : j.fileError ? { outputFileError: j.fileError } : {}),
    outputIncomplete: j.incomplete,
  };
}

/** @param {string} text @param {number} n */
function prefix(text, n) {
  const b = Buffer.from(text.slice(0, n));
  let end = Math.min(b.length, n);
  while (end > 0 && (b[end] & 0xc0) === 0x80) end--;
  return b.toString('utf8', 0, end);
}

/** @param {unknown} value */
const size = value => Buffer.byteLength(JSON.stringify(value));

/**
 * Cap the serialized read result, including JSON escaping.
 * @template {{name?: string, output?: string, truncated?: boolean}} T
 * @param {T} value
 */
function capResult(value) {
  if (size(value) <= DEFAULT_MAX_BYTES) return value;
  value = { ...value };
  if (value.name && Buffer.byteLength(value.name) > 200) value.name = prefix(value.name, 200) + '…';
  while (value.output) {
    const over = size(value) - DEFAULT_MAX_BYTES;
    if (over <= 0) break;
    const bytes = Buffer.from(value.output);
    value.output = decode(bytes.subarray(Math.max(over, Math.ceil(bytes.length / 4))));
    value.truncated = true;
  }
  return value;
}

module.exports = {
  DEFAULT_MAX_BYTES, DEFAULT_MAX_LINES, TAIL_BYTES, appendTail, readOutput, capResult,
};
