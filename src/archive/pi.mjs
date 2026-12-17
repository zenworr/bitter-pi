import { isAscii } from 'node:buffer';
import { messageRows } from '../shared/pi-transcript.mjs';

/** @import { Entry, Row } from './types.ts' */

/** @param {Entry} header */
export function session(header, path = '') {
  if (header?.type !== 'session' || typeof header.id !== 'string' || !header.id) return null;
  if (/(?:^|\/)run-\d+\/session\.jsonl$/.test(path)) return null;
  return header.id;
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
// original entry ID, not the derived block or line ID.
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
  const mode = full ? 'session' : 'prose';
  let line = 0;
  for (const e of entries) {
    if (++line === 1) parent = e?.parentSession;
    if (!e) continue;
    if (e.type === 'session_info') title = e.name;
    if (e.type === 'context_edit' && e.targetId) edited.add(e.targetId);
    for (const row of messageRows(e, mode, e.id ?? 'line:' + line)) {
      row.parentId = e.parentId;
      pending.push({ id: e.id, value: encode(row) });
    }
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
