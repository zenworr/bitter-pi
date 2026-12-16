import { SettingsManager, type ExtensionAPI, type ExtensionContext, type SessionEntry } from '@earendil-works/pi-coding-agent';
import type { Usage } from '@earendil-works/pi-ai';
import { Type } from 'typebox';

const number = Type.Union([Type.Number(), Type.Null()]);
const string = Type.Union([Type.String(), Type.Null()]);
const usage = Type.Object({ input: number, output: number, cacheRead: number, cacheWrite: number, costUsd: number });
const totals = Type.Object({ direct: usage, subagents: Type.Optional(usage) });
const outputSchema = Type.Object({
  model: Type.Object({ provider: string, id: string, thinking: string }),
  time: Type.Object({ utc: string, local: string, timezone: string, sessionStartedAt: string, sessionDurationSeconds: number,
    lastUserInputAt: string, sinceUserInputSeconds: number }),
  context: Type.Object({ used: number, window: number, remaining: number, autoCompaction: Type.Boolean(), threshold: number, reserve: number }),
  compactions: Type.Object({ count: Type.Integer(), last: Type.Union([Type.Object({ timestamp: string, tokensBefore: number }), Type.Null()]) }),
  usage: Type.Object({ lastInference: Type.Union([usage, Type.Null()]), sinceInput: Type.Union([totals, Type.Null()]), session: totals }),
});

const keys = ['input', 'output', 'cacheRead', 'cacheWrite', 'costUsd'] as const;
type Counts = Record<typeof keys[number], number | null>;
type Totals = { direct?: Counts; subagents?: Counts };
const empty = (): Counts => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, costUsd: 0 });
const finite = (n: unknown) => typeof n === 'number' && Number.isFinite(n) && n >= 0 ? n : null;
const timestamp = (s?: string) => typeof s === 'string' && Number.isFinite(Date.parse(s)) ? new Date(s).toISOString() : null;
function recorded({ direct, subagents }: Totals) {
  return { direct: direct ?? add(empty(), undefined), ...(subagents && { subagents }) };
}

function add(counts: Counts, charge: Usage | undefined) {
  for (const key of keys) {
    const value = finite(key === 'costUsd' ? charge?.cost?.total : charge?.[key]);
    const previous = counts[key];
    counts[key] = value === null || previous === null ? null : previous + value;
  }
  return counts;
}

// Mirror Pi's session accounting without projecting or inspecting message content.
function accumulate(total: Totals, entry: SessionEntry) {
  switch (entry.type) {
    case 'usage':
      add(entry.kind === 'subagent' ? total.subagents ??= empty() : total.direct ??= empty(), entry.usage);
      break;
    case 'compaction':
    case 'branch_summary':
      if (entry.usage) add(total.direct ??= empty(), entry.usage);
      break;
    case 'message': {
      const m = entry.message;
      if (m.role === 'assistant' || (m.role === 'toolResult' && m.usage)) add(total.direct ??= empty(), m.usage);
    }
  }
}

function localTime(now: Date) {
  const offset = -now.getTimezoneOffset();
  const digits = (n: number) => String(n).padStart(2, '0');
  const local = new Date(now.getTime() + offset * 60000).toISOString().slice(0, -1);
  return `${local}${offset < 0 ? '-' : '+'}${digits(Math.floor(Math.abs(offset) / 60))}:${digits(Math.abs(offset) % 60)}`;
}

export function snapshot(pi: ExtensionAPI, ctx: ExtensionContext) {
  const manager = ctx.sessionManager;
  const session: Totals = {};
  for (const entry of manager.getEntries()) accumulate(session, entry);
  let sinceInput: Totals | null = null;
  let lastInference: Counts | null = null;
  let lastUserInputAt: string | null = null;
  let count = 0, last = null;
  for (const entry of manager.getBranch()) {
    if (entry.type === 'message' && entry.message.role === 'user') {
      lastUserInputAt = timestamp(entry.timestamp);
      sinceInput = {};
    }
    if (entry.type === 'message' && entry.message.role === 'assistant') {
      lastInference = entry.message.usage ? add(empty(), entry.message.usage) : null;
    }
    if (entry.type === 'compaction') {
      count++;
      last = { timestamp: timestamp(entry.timestamp), tokensBefore: finite(entry.tokensBefore) };
    }
    if (sinceInput) accumulate(sinceInput, entry);
  }
  const now = new Date();
  const elapsed = (timestamp: string | null) => timestamp ? finite(Math.max(0, Math.floor((now.getTime() - Date.parse(timestamp)) / 1000))) : null;
  const sessionStartedAt = timestamp(manager.getHeader()?.timestamp);
  const model = ctx.model;
  // Pi cannot estimate some legacy histories (e.g. missing post-cut usage).
  let current;
  try { current = ctx.getContextUsage(); } catch { /* retain model limits and recorded totals */ }
  const used = finite(current?.tokens), window = finite(current?.contextWindow ?? model?.contextWindow);
  const { compaction } = pi.getSettings();
  const { enabled, reserveTokens: reserve } = SettingsManager.inMemory({ compaction }).getCompactionSettings(model);
  return {
    model: { provider: model?.provider ?? null, id: model?.id ?? null, thinking: pi.getThinkingLevel() ?? null },
    time: { utc: now.toISOString(), local: localTime(now), timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      sessionStartedAt, sessionDurationSeconds: elapsed(sessionStartedAt), lastUserInputAt, sinceUserInputSeconds: elapsed(lastUserInputAt) },
    context: { used, window, remaining: window !== null && used !== null ? Math.max(0, window - used) : null,
      autoCompaction: enabled, threshold: enabled && window !== null ? window - reserve : null, reserve },
    compactions: { count, last }, usage: { lastInference, sinceInput: sinceInput && recorded(sinceInput), session: recorded(session) },
  };
}

export function registerInfo(pi: ExtensionAPI) {
  pi.registerTool({
    name: 'session_info', label: 'Session info', parameters: Type.Object({}), outputSchema,
    description: 'Read model, thinking level, UTC and local time, elapsed time, context usage, automatic compaction threshold, count and last compaction. Includes recorded tokens, cache reads/writes and estimated USD costs for the last response, since the last input message and across the session. Unknown values are null.',
    annotations: { readOnlyHint: true },
    async execute(_id, _args, _signal, _update, ctx) {
      const structuredContent = snapshot(pi, ctx);
      return { content: [{ type: 'text', text: JSON.stringify(structuredContent) }], structuredContent, details: {} };
    },
  });
}
