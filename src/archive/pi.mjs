import { isAscii } from 'node:buffer';
import { messageRows } from '../shared/pi-transcript.mjs';

/** @import { Entry } from './types.ts' */

/** @param {Entry} header */
export function session(header, path = '') {
  if (header?.type !== 'session' || typeof header.id !== 'string' || !header.id) return null;
  if (/(?:^|\/)run-\d+\/session\.jsonl$/.test(path)) return null;
  return header.id;
}

/** @param {string | undefined} name */
export const isAgentName = (name) => /^(?:subagent-|[a-z][a-z0-9_-]*#[0-9a-f]{8}$)/i.test(name ?? '');

// Like Pi, ignore broken JSON. A null placeholder preserves line-based IDs.
/** @param {Buffer} line @param {BufferEncoding} encoding @returns {Entry | null} */
export function decode(line, encoding = 'utf8') {
  try {
    return JSON.parse(line.toString(encoding));
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    return null;
  }
}

// JSON syntax and Pi discriminators are ASCII. Parse the entire record as
// bytes first, including discarded payloads. Decode retained non-ASCII
// records from the original UTF-8 before using any IDs, titles or text.
/** @param {Buffer} line @returns {Entry | null} */
export function prose(line) {
  const e = decode(line, 'latin1');
  if (!e) return null;
  if (e.type === 'message') {
    const m = e.message;
    if (m?.role !== 'assistant' && m?.role !== 'user') return null;
    if (Array.isArray(m.content) && !m.content.some((b) => b?.type === 'text')) return null;
  } else if (e.type !== 'session_info' && e.type !== 'context_edit') return null;
  return isAscii(line) ? e : decode(line);
}

// A rename or edit can come last, and edits apply to all blocks of an entry.
/** @param {Iterable<Entry | null>} entries */
export function metadata(entries) {
  /** @type {Set<string>} */
  const edited = new Set();
  let title, parent, line = 0;
  for (const e of entries) {
    if (++line === 1) parent = e?.parentSession;
    if (e?.type === 'session_info') title = e.name;
    if (e?.type === 'context_edit' && e.targetId) edited.add(e.targetId);
  }
  return { title, edited, child: !!parent && isAgentName(title) };
}

/** @param {Entry} entry @param {boolean} full @param {number} line */
export function* project(entry, full, line) {
  for (const row of messageRows(entry, full ? 'session' : 'prose', entry.id ?? 'line:' + line)) {
    row.parentId = entry.parentId;
    yield row;
  }
}

/** @param {Iterable<Entry | null>} entries @param {boolean} full @param {Set<string>} [edited] */
export function* rows(entries, full = false, edited) {
  if (!edited) {
    if (!Array.isArray(entries)) entries = Array.from(entries);
    const info = metadata(entries);
    if (info.child) return;
    edited = info.edited;
  }
  // Pi appends parents first. Keep only the last visible row ID on each path.
  /** @type {Map<string, string | null> | undefined} */
  const tails = full ? new Map() : undefined;
  let line = 0;
  for (const e of entries) {
    line++;
    if (!e || e.type === 'session') continue;
    const hidden = e.id && edited.has(e.id);
    if (!tails) {
      if (!hidden) yield* project(e, false, line);
      continue;
    }
    // Omitted entries inherit their parent's tail; multiple blocks form a chain.
    let tail = e.parentId ? tails.get(e.parentId) ?? null : null;
    if (!hidden) {
      for (const row of project(e, true, line)) {
        if (tail !== (e.parentId ?? null)) row.visibleParentId = tail;
        tail = row.id;
        yield row;
      }
    }
    if (e.id) tails.set(e.id, tail);
  }
}
