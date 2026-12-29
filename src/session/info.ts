import { SettingsManager, type ExtensionAPI, type ExtensionContext, type SessionEntry } from '@earendil-works/pi-coding-agent';
import type { Usage } from '@earendil-works/pi-ai';
import { Type } from 'typebox';
import { ours } from '../shared/loadout.ts';
import { sessionCards } from '../shared/activity.ts';
const { sessionCard } = sessionCards();

const number = Type.Union([Type.Number(), Type.Null()]);
const string = Type.Union([Type.String(), Type.Null()]);
const usage = Type.Object({ input: number, output: number, cacheRead: number, cacheWrite: number, costUsd: number });
const totals = Type.Object({ direct: usage, subagents: Type.Optional(usage) });
const outputSchema = Type.Object({
  model: Type.Object({ provider: string, id: string, thinking: string }),
  time: Type.Object({ utc: string, local: string, timezone: string, sessionStartedAt: string, sessionDurationSeconds: number,
    lastUserInputAt: string, sinceUserInputSeconds: number }),
  context: Type.Object({ used: number, window: number, remaining: number, autoCompaction: Type.Boolean(),
    threshold: number, reserve: number, keepRecentTokens: Type.Number() }),
  compactions: Type.Object({ count: Type.Integer(), last: Type.Union([Type.Object({ timestamp: string, tokensBefore: number }), Type.Null()]) }),
  usage: Type.Object({ lastInference: Type.Union([usage, Type.Null()]), sinceInput: Type.Union([totals, Type.Null()]), session: totals }),
});

type Counts = Record<'input' | 'output' | 'cacheRead' | 'cacheWrite' | 'costUsd', number | null>;
type Totals = { direct?: Counts; subagents?: Counts };
const empty = (): Counts => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, costUsd: 0 });
const finite = (n: unknown) => typeof n === 'number' && Number.isFinite(n) && n >= 0 ? n : null;
const timestamp = (s?: string) => typeof s === 'string' && Number.isFinite(Date.parse(s)) ? new Date(s).toISOString() : null;
function recorded({ direct, subagents }: Totals) {
  return { direct: direct ?? add(empty(), undefined), ...(subagents && { subagents }) };
}

function sum(previous: number | null, delta?: number) {
  return previous !== null && typeof delta === 'number' && delta >= 0 && Number.isFinite(delta) ? previous + delta : null;
}
function add(counts: Counts, charge: Usage | undefined) {
  counts.input = sum(counts.input, charge?.input);
  counts.output = sum(counts.output, charge?.output);
  counts.cacheRead = sum(counts.cacheRead, charge?.cacheRead);
  counts.cacheWrite = sum(counts.cacheWrite, charge?.cacheWrite);
  counts.costUsd = sum(counts.costUsd, charge?.cost?.total);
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

export type Snapshot = ReturnType<typeof snapshot>;
function snapshot(pi: ExtensionAPI, ctx: ExtensionContext) {
  const manager = ctx.sessionManager;
  const session: Totals = {};
  const sinceInput: Totals = {};
  let input: string | null | undefined;
  let lastInference: Counts | null | undefined;
  let count = 0, last = null;
  // Parents precede children in Pi's append-only log. Follow only the current
  // parent chain while summing all branches; no second branch copy or index.
  const entries = manager.getEntries();
  let next = manager.getLeafId();
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i];
    accumulate(session, entry);
    if (entry.id !== next) continue;
    next = entry.parentId;
    if (entry.type === 'message') {
      const message = entry.message;
      if (message.role === 'user' && input === undefined) input = timestamp(entry.timestamp);
      if (message.role === 'assistant' && lastInference === undefined)
        lastInference = message.usage ? add(empty(), message.usage) : null;
    } else if (entry.type === 'compaction') {
      count++;
      last ??= { timestamp: timestamp(entry.timestamp), tokensBefore: finite(entry.tokensBefore) };
    }
    if (input === undefined) accumulate(sinceInput, entry);
  }
  const lastUserInputAt = input ?? null;
  const now = new Date();
  const elapsed = (timestamp: string | null) => timestamp ? finite(Math.max(0, Math.floor((now.getTime() - Date.parse(timestamp)) / 1000))) : null;
  const sessionStartedAt = timestamp(manager.getHeader()?.timestamp);
  const model = ctx.model;
  // Pi cannot estimate some legacy histories (e.g. missing post-cut usage).
  let current;
  try { current = ctx.getContextUsage(); } catch { /* retain model limits and recorded totals */ }
  // Under a router Pi reports the last physical window; the virtual model's
  // own catalog window is not a fallback for an unknown route.
  const used = finite(current?.tokens);
  const window = finite(current?.contextWindow ?? (model?.api === 'pi-virtual' ? null : model?.contextWindow)) || null;
  const { compaction } = pi.getSettings();
  const { enabled, reserveTokens: reserve, keepRecentTokens } = SettingsManager.inMemory({ compaction }).getCompactionSettings(model);
  return {
    model: { provider: model?.provider ?? null, id: model?.id ?? null, thinking: pi.getThinkingLevel() ?? null },
    time: { utc: now.toISOString(), local: localTime(now), timezone: Intl.DateTimeFormat().resolvedOptions().timeZone ?? null,
      sessionStartedAt, sessionDurationSeconds: elapsed(sessionStartedAt), lastUserInputAt, sinceUserInputSeconds: elapsed(lastUserInputAt) },
    context: { used, window, remaining: window !== null && used !== null ? Math.max(0, window - used) : null,
      autoCompaction: enabled, threshold: enabled && window !== null ? window - reserve : null, reserve, keepRecentTokens },
    compactions: { count, last }, usage: { lastInference: lastInference ?? null, sinceInput: input === undefined ? null : recorded(sinceInput), session: recorded(session) },
  };
}

export function registerInfo(pi: ExtensionAPI) {
  pi.registerTool({
    ...sessionCard,
    name: 'session', label: 'Session info', parameters: ours(Type.Object({})), outputSchema,
    description: 'Check model, reasoning effort, time and context usage. Compaction details include the automatic threshold, retention target, count and latest time on this branch. ' +
      'Token counts, cache usage and estimated USD costs cover the last reply, this branch since the last user message, and the session across all branches. ' +
      'Totals separate recorded subagent usage. Unknown values are null.',
    annotations: { readOnlyHint: true },
    async execute(_id, _args, _signal, _update, ctx) {
      const structuredContent = snapshot(pi, ctx);
      return { content: [{ type: 'text', text: JSON.stringify(structuredContent) }], structuredContent, details: {} };
    },
  });
}
