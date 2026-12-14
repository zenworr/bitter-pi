import { once } from 'node:events';
import { setImmediate } from 'node:timers/promises';
import { Worker } from 'node:worker_threads';
import { contentText } from '@earendil-works/pi-ai';
import {
  createEditToolDefinition,
  type EditToolInput,
  type SessionEntry,
  type SessionMessageEntry,
} from '@earendil-works/pi-coding-agent';
import type { RecallArgs } from './recall.ts';

type Row = { id: string; label: string; text: string };
type Hit = Row & { index: number; score: number };
const pageSize = 8;
// Pi stores the original arguments. Its normalizer accepts old and current edit formats.
const { prepareArguments } = createEditToolDefinition('.');
function editText(args: Record<string, unknown>) {
  const { edits } = (prepareArguments?.({ ...args }) ?? args) as Partial<EditToolInput>;
  if (!Array.isArray(edits)) return;
  return (
    edits
      .filter((e) => typeof e?.oldText === 'string' && typeof e.newText === 'string')
      .map((e) => `Before:\n${e.oldText}\nAfter:\n${e.newText}`)
      .join('\n') || undefined
  );
}

// Only visible text and the public inputs of Pi's file tools. A request isn't proof it succeeded.
function* rows(e: SessionMessageEntry, path?: string): Generator<Row> {
  const m = e.message;
  if (m.role !== 'assistant' && m.role !== 'user' && m.role !== 'toolResult') return;
  if (!path) {
    const text =
      Array.isArray(m.content) && m.content.length === 1 && m.content[0].type === 'text'
        ? m.content[0].text
        : contentText(m.content);
    if (text) yield { id: e.id, label: m.role === 'toolResult' ? m.toolName : m.role, text };
  }
  if (m.role !== 'assistant') return;
  for (const [i, call] of m.content.entries()) {
    if (call.type !== 'toolCall' || (call.name !== 'write' && call.name !== 'edit')) continue;
    const args = call.arguments;
    const file = args.path;
    if (typeof file !== 'string' || (path && !file.toLowerCase().includes(path))) continue;
    const text = call.name === 'write' ? args.content : editText(args);
    if (typeof text === 'string')
      yield { id: `${e.id}:${i + 1}`, label: `${call.name} request: ${file}`, text };
  }
}

// Exact phrases outrank all-word matches. Within the latter, prefer words close together.
function rank(row: Row, phrase: string, words: string[]): Hit | undefined {
  if (!phrase) return { ...row, index: 0, score: 0 };
  const text = row.text.toLowerCase();
  const index = text.indexOf(phrase);
  if (index >= 0) return { ...row, index, score: 0 };
  const label = row.label.toLowerCase();
  if (label.includes(phrase)) return { ...row, index: 0, score: 0 };
  if (words.length < 2) return;
  let first = Infinity,
    last = 0;
  for (const word of words) {
    const pos = text.indexOf(word);
    if (pos < 0 && !label.includes(word)) return;
    if (pos >= 0) first = Math.min(first, pos);
    last = Math.max(last, pos);
  }
  if (!Number.isFinite(first)) first = 0;
  return { ...row, index: first, score: 1 + last - first };
}

// A backtracking regex must never block Pi. Send bounded batches of already-filtered text,
// not the session file or the entire transcript. Termination also interrupts a stuck match.
function regexSearch(pattern: string, signal?: AbortSignal) {
  const worker = new Worker(new URL('./regex.mjs', import.meta.url), {
    execArgv: [], // Host flags such as --input-type are invalid for a worker file.
    workerData: new RegExp(pattern, 'i'),
  });
  const failure = new AbortController();
  worker.once('error', (err) => failure.abort(err));
  worker.once('exit', () => failure.abort(new Error('Regex worker exited.')));
  const stop = AbortSignal.any([failure.signal, AbortSignal.timeout(10_000), ...(signal ? [signal] : [])]);
  return {
    async match(batch: Row[]): Promise<Hit[]> {
      stop.throwIfAborted();
      worker.postMessage(batch);
      const [positions] = await once(worker, 'message', { signal: stop });
      return positions.map(([i, index]: [number, number]) => ({ ...batch[i], index, score: 0 }));
    },
    close: () => worker.terminate(),
  };
}

// Move both ends of a page to the same side of a split surrogate pair.
function slice(text: string, start: number, end: number) {
  const edge = (i: number) => (/[\uDC00-\uDFFF]/.test(text[i]) ? i - 1 : i);
  return text.slice(edge(start), edge(end));
}

// Bound historical paths/tool names as well as payloads, and keep each hit on one line.
function heading({ id, label }: Row) {
  return `${id} ${slice(label, 0, 320).replace(/\s+/g, ' ')}`;
}

function expand(row: Row, page: number) {
  const size = 12_000;
  const pages = Math.ceil(row.text.length / size) || 1;
  if (page > pages) throw new Error(`Last page: ${pages}.`);
  return `[${heading(row)}, page ${page}/${pages}]\n${slice(row.text, (page - 1) * size, page * size)}`;
}

export async function search(entries: Iterable<SessionEntry>, args: RecallArgs, signal?: AbortSignal) {
  signal?.throwIfAborted();
  const { regex, page = 1 } = args;
  const query = args.query?.trim().toLowerCase() ?? '',
    id = args.id?.trim(),
    path = args.path?.trim().toLowerCase();
  const count = [query, regex, id].filter(Boolean).length;
  if (count > 1 || (!count && !path)) throw new Error('Use query, regex or id, or specify path alone.');
  const entryId = id?.split(':', 1)[0];
  const words = [...new Set(query.split(/\s+/))];
  const end = page * pageSize;
  const hits: Hit[] = [],
    edited = new Set<string>();
  const worker = regex ? regexSearch(regex, signal) : undefined;
  let batch: Row[] = [],
    chars = 0,
    exact = 0;
  let boundary: string | undefined,
    covered = false,
    start = performance.now();
  try {
    // Newest first. Even direct lookups must respect the current branch, edits and retained tail.
    scan: for (const e of entries) {
      if (performance.now() - start > 3) {
        await setImmediate(undefined, { signal });
        start = performance.now();
      }
      if (e.type === 'context_edit') edited.add(e.targetId);
      if (e.type === 'compaction') boundary ??= e.firstKeptEntryId;
      if (!covered) {
        covered = e.id === boundary;
        continue;
      }
      if (e.type !== 'message' || edited.has(e.id)) continue;
      const toolId = e.message.role === 'toolResult' ? e.message.toolCallId : undefined;
      if (id && e.id !== entryId && id !== toolId) continue;
      for (const row of rows(e, path)) {
        if (id) {
          if (row.id === id || toolId === id) return expand(row, page);
        } else if (worker) {
          batch.push(row);
          chars += row.text.length;
          if (chars >= 512 * 1024 || batch.length >= 256) {
            hits.push(...(await worker.match(batch)));
            batch = [];
            chars = 0;
            if (hits.length > end) break scan;
          }
        } else {
          const hit = rank(row, query, words);
          if (hit) hits.push(hit);
          if (hit?.score === 0 && ++exact > end) break scan;
        }
      }
    }
    if (worker && batch.length) hits.push(...(await worker.match(batch)));
  } finally {
    if (worker) await worker.close();
  }
  if (!boundary) return 'Nothing compacted yet.';
  if (!hits.length) return 'No matching compacted text.';
  const results = hits.sort((a, b) => a.score - b.score).slice(end - pageSize, end);
  if (!results.length) throw new Error(`Last page: ${Math.ceil(hits.length / pageSize)}.`);
  const lines = results.map((hit) => {
    const start = Math.max(0, hit.index - 80);
    const snippet = slice(hit.text, start, start + 320).replace(/\s+/g, ' ');
    return `[${heading(hit)}] ${start ? '…' : ''}${snippet}${start + 320 < hit.text.length ? '…' : ''}`;
  });
  if (hits.length > end) lines.push(`More matches: page ${page + 1}.`);
  return lines.join('\n');
}
