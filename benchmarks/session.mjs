import { createReadStream } from 'node:fs';
import { createInterface } from 'node:readline';

const known = new Set(['read', 'bash', 'edit', 'write', 'grep', 'find', 'ls', 'codemode', 'tool_search',
  'web_search', 'web_fetch', 'history', 'archive', 'session', 'compact', 'store_keys', 'browser', 'computer',
  'agent_run', 'processes', 'send', 'wait', 'stop', 'agent',
  'agent_history', 'parent_history', 'agent_result', 'agent_steer', 'agent_stop',
  'job_run', 'job_watch', 'job_read', 'job_list', 'job_cancel']);
const safeName = name => known.has(name) ? name : 'other';
const timed = ms => Number.isFinite(ms) && ms >= 0;
const oversizedAboveChars = 10_000;
const piId = /^[a-f\d]{8}(?:-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{12})?$/i;

function instant(value) {
  return typeof value === 'string' && /^\d{4}-\d\d-\d\d(T\d\d:\d\d(:\d\d(\.\d+)?)?(Z|[+-]\d\d:\d\d))?$/.test(value)
    ? Date.parse(value) : NaN;
}

function record(groups, name, error, ms, chars) {
  const row = groups[name] ??= { count: 0, errors: 0, times: [] };
  row.count++;
  if (error) row.errors++;
  if (timed(ms)) row.times.push(ms);
  if (chars !== undefined) {
    row.textChars = (row.textChars ?? 0) + chars;
    row.maxTextChars = Math.max(row.maxTextChars ?? 0, chars);
  }
}

function summarize(groups) {
  for (const row of Object.values(groups)) {
    const t = row.times.sort((a, b) => a - b), n = t.length;
    delete row.times;
    row.timed = n;
    row.medianMs = n ? (t[Math.floor((n - 1) / 2)] + t[Math.floor(n / 2)]) / 2 : null;
    row.p95Ms = t[Math.ceil(n * 0.95) - 1] ?? null;
    row.maxMs = t.at(-1) ?? null;
  }
  return groups;
}

async function report(path, since) {
  const topLevel = {}, nested = {}, slowestScripts = [];
  let results = 0, textChars = 0, oversized = 0, oversizedChars = 0, successfulScriptsWithErrors = 0;
  const lines = createInterface({ input: createReadStream(path), crlfDelay: Infinity });
  for await (const line of lines) {
    if (!line.trim()) continue;
    const entry = JSON.parse(line), m = entry?.message;
    if (entry?.type !== 'message' || m?.role !== 'toolResult') continue;
    const time = instant(entry.timestamp);
    if (since !== undefined && !(time >= since)) continue;
    let chars = 0;
    for (const part of m.content ?? []) {
      if (part?.type === 'text' && typeof part.text === 'string') chars += part.text.length;
    }
    results++;
    textChars += chars;
    if (chars > oversizedAboveChars) {
      oversized++;
      oversizedChars += chars;
    }
    record(topLevel, safeName(m.toolName), m.isError === true, m.durationMs, chars);
    if (m.toolName !== 'codemode') continue;

    // Pi 1.10 details.calls has named timings. Don't also count message.nestedCalls.
    let slowestNested = null, errors = 0;
    for (const call of m.details?.calls ?? []) {
      if (typeof call?.name !== 'string' || !call.name.trim()) continue;
      const name = safeName(call.name), { durationMs, status } = call;
      record(nested, name, status === 'error', durationMs);
      if (status === 'error') errors++;
      if (timed(durationMs) && (!slowestNested || durationMs > slowestNested.durationMs)) {
        slowestNested = { name, durationMs };
      }
    }
    if (errors && m.isError === false) successfulScriptsWithErrors++;
    if (!timed(m.durationMs)) continue;
    const parentEntryId = typeof entry.id === 'string' && piId.test(entry.id) ? entry.id : null;
    slowestScripts.push({ timestamp: Number.isFinite(time) ? new Date(time).toISOString() : null,
      parentEntryId, durationMs: m.durationMs, nestedErrors: errors, slowestNested });
    slowestScripts.sort((a, b) => b.durationMs - a.durationMs);
    if (slowestScripts.length > 5) slowestScripts.pop();
  }
  return {
    scope: 'All physical entries, including alternate branches; not necessarily the active branch.',
    timing: 'Recorded durations only. Nested calls may overlap; their sum is not wall time.',
    results, textChars, oversizedAboveChars, oversized, oversizedShare: results ? oversized / results : 0,
    oversizedCharShare: textChars ? oversizedChars / textChars : 0,
    topLevel: summarize(topLevel), nested: summarize(nested), successfulScriptsWithErrors, slowestScripts,
  };
}

const [path, flag, value, ...extra] = process.argv.slice(2);
const since = value === undefined ? undefined : instant(value);
if (!path || path.startsWith('-') || extra.length || (flag !== undefined &&
    (flag !== '--since' || !Number.isFinite(since)))) {
  console.error('Usage: node benchmarks/session.mjs SESSION.jsonl [--since ISO]');
  process.exitCode = 1;
} else {
  try {
    console.log(JSON.stringify(await report(path, since)));
  } catch {
    console.error('Unable to read or parse session JSONL.');
    process.exitCode = 1;
  }
}
