'use strict';
const { DEFAULT_MAX_BYTES, DEFAULT_MAX_LINES, truncateHead, truncateTail } = require('./host.cjs');
/** @import { Activity, Artifact, JobOutput, ReadPreview } from './types.ts' */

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

/** @param {Artifact} x @param {'output' | 'evidence'} kind */
function fileFields(x, kind) {
  if (x.file) return kind === 'output' ? { outputFile: x.file } : { evidenceFile: x.file };
  if (!x.fileError) return {};
  return kind === 'output' ? { outputFileError: x.fileError } : { evidenceFileError: x.fileError };
}

// The slice may start inside a UTF-8 character.
/** @param {Buffer} buf */
function decode(buf) {
  let i = 0;
  while (i < buf.length && (buf[i] & 0xc0) === 0x80) i++;
  return buf.toString('utf8', i);
}

/** @param {JobOutput} j @param {number} [cursor] */
function readOutput(j, cursor) {
  if (cursor !== undefined && (!Number.isSafeInteger(cursor) || cursor < 0 || cursor > j.bytes))
    throw Error('invalid: cursor outside available range');
  const from = cursor ?? 0, tailStart = Math.max(0, j.bytes - TAIL_BYTES);
  const first = Math.max(from, tailStart);
  const start = first % TAIL_BYTES, stop = start + (j.bytes - first);
  const slice = stop <= TAIL_BYTES ? j.tail.subarray(start, stop)
    : Buffer.concat([j.tail.subarray(start), j.tail.subarray(0, stop - TAIL_BYTES)]);
  // Leave an incomplete trailing character for the next byte cursor.
  let i = slice.length - 1;
  while (i >= 0 && i >= slice.length - 4 && (slice[i] & 0xc0) === 0x80) i--;
  const lead = slice[i];
  const need = lead >= 0xf0 ? 4 : lead >= 0xe0 ? 3 : lead >= 0xc0 ? 2 : 1;
  const end = i >= 0 && i + need > slice.length ? i : slice.length;
  const t = truncateTail(decode(slice.subarray(0, end)));
  return {
    output: t.content,
    cursor: first + end,
    ...(t.truncated || from < tailStart ? { truncated: true } : {}),
    ...fileFields(j, 'output'),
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

/** @param {string} text */
function headOf(text) {
  // Bound line splitting. Compact JSON may exceed the budget in its first line alone.
  const h = truncateHead(text.slice(0, DEFAULT_MAX_BYTES + 1));
  return h.firstLineExceedsLimit ? { ...h, content: prefix(text, DEFAULT_MAX_BYTES) } : h;
}

/** @param {unknown} value */
const size = value => Buffer.byteLength(JSON.stringify(value));

/**
 * Cap the serialized result, including JSON escaping and pagination metadata.
 * @template {Partial<ReadPreview> & {id?: string, label?: string, source?: string,
 *   items?: Activity[], next?: string, omitted?: number}} T
 * @param {T} value
 */
function capResult(value) {
  if (!value.items && size(value) <= DEFAULT_MAX_BYTES) return value;
  value = { ...value };
  if (value.items) {
    const items = value.items;
    value.items = [];
    const capacity = DEFAULT_MAX_BYTES - size(value) - 96; // next + omitted
    let left = capacity;
    for (let row of items) {
      let bytes = size(row) + 1;
      if (bytes > capacity && row.label) {
        row = { ...row, label: prefix(row.label, 200) + '…' };
        bytes = size(row) + 1;
      }
      left -= bytes;
      if (left < 0) {
        value.next = value.items.at(-1)?.id;
        value.omitted = items.length - value.items.length;
        break;
      }
      value.items.push(row);
    }
    return value;
  }
  if (value.label && Buffer.byteLength(value.label) > 200) value.label = prefix(value.label, 200) + '…';
  if (value.source && Buffer.byteLength(value.source) > 200) value.source = prefix(value.source, 200) + '…';
  // Job output keeps its end; watch evidence keeps its start.
  /** @type {('output' | 'evidence')[]} */
  const fields = ['output', 'evidence'];
  for (const k of fields) {
    while (value[k]) {
      const over = size(value) - DEFAULT_MAX_BYTES;
      if (over <= 0) return value;
      const text = value[k], len = Buffer.byteLength(text);
      const drop = Math.max(over, Math.ceil(len / 4));
      value[k] = k === 'output' ? decode(Buffer.from(text).subarray(drop)) : prefix(text, Math.max(0, len - drop));
      value.truncated = true;
    }
  }
  return value;
}

module.exports = {
  DEFAULT_MAX_BYTES, DEFAULT_MAX_LINES, TAIL_BYTES, appendTail, readOutput, fileFields, headOf, capResult,
};
