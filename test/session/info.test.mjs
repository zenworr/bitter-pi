import assert from 'node:assert/strict';
import test from 'node:test';
import { SessionManager, SettingsManager } from '@earendil-works/pi-coding-agent';
import { Check } from 'typebox/value';
import activate from '../../extensions/session.ts';

// Binary fractions keep sums exact; reasoning and cacheWrite1h are subsets, not extra tokens.
const usage = n => ({
  input: n, output: 2 * n, cacheRead: 3 * n, cacheWrite: 4 * n, totalTokens: 10 * n,
  reasoning: n, cacheWrite1h: n,
  cost: { input: n / 128, output: n / 128, cacheRead: n / 128, cacheWrite: n / 128, total: n / 32 },
});
const totals = n => ({ input: n, output: 2 * n, cacheRead: 3 * n, cacheWrite: 4 * n, costUsd: n / 32 });
const unknown = { input: null, output: null, cacheRead: null, cacheWrite: null, costUsd: null };
const user = () => ({ role: 'user', content: 'PRIVATE request', timestamp: Date.now() });
const answer = usage => ({
  role: 'assistant', api: 'openai-responses', provider: 'openai', model: 'earlier', timestamp: Date.now(),
  content: [{ type: 'text', text: 'PRIVATE answer' }], stopReason: 'stop', usage,
});

async function fixture(sm = SessionManager.inMemory()) {
  const tools = [], starts = [];
  const settings = {};
  const ctx = {
    sessionManager: sm, cwd: sm.getCwd(), mode: 'rpc', thinkingLevel: 'high',
    model: { provider: 'openai', id: 'current', contextWindow: 100000 },
    getContextUsage: () => ({ tokens: 0, contextWindow: 100000, percent: 0 }),
  };
  await activate({
    registerTool: tool => tools.push(tool),
    registerCommand() {}, events: { on: () => () => {}, emit() {} },
    on(event, handler) { if (event === 'session_start') starts.push(handler); },
    getThinkingLevel: () => ctx.thinkingLevel, getSettings: () => structuredClone(settings),
  });
  const tool = tools.find(t => t.name === 'session');
  async function info() {
    const result = await tool.execute('info', {}, undefined, undefined, ctx);
    assert.ok(!result.isError);
    assert.equal(result.usage, undefined);
    assert.equal(result.content.length, 1);
    const [{ type, text }] = result.content;
    assert.equal(type, 'text');
    assert.deepEqual(JSON.parse(text), result.structuredContent);
    assert.equal(text.length, JSON.stringify(result.structuredContent).length, 'compact JSON');
    assert.ok(Check(tool.outputSchema, result.structuredContent), 'result matches outputSchema');
    assert.doesNotMatch(JSON.stringify(result), /PRIVATE/);
    return result.structuredContent;
  }
  return { sm, settings, ctx, tool, info, starts };
}

test('session is a read-only, no-argument direct tool with structured output and no prompt guidelines', async () => {
  const { tool, info } = await fixture();
  assert.equal(tool.exposure ?? 'direct', 'direct');
  assert.equal(tool.annotations?.readOnlyHint, true);
  assert.equal(tool.parameters.type, 'object');
  assert.deepEqual(tool.parameters.properties, {});
  assert.ok(tool.outputSchema);
  assert.match(tool.description, /last reply.*this branch since the last user message.*all branches/i);
  assert.match(tool.description, /separate recorded subagent usage.*unknown values are null/i);
  assert.deepEqual(tool.promptGuidelines ?? [], []);
  const s = await info();
  assert.deepEqual(Object.keys(s).sort(), ['compactions', 'context', 'model', 'time', 'usage']);
  assert.deepEqual(s.compactions, { count: 0, last: null });
  assert.deepEqual(s.usage, { lastInference: null, sinceInput: null, session: { direct: unknown } });
  assert.equal(s.time.lastUserInputAt, null);
  assert.equal(s.time.sinceUserInputSeconds, null);
  const { reserveTokens, keepRecentTokens } = SettingsManager.inMemory().getCompactionSettings();
  assert.deepEqual(s.context, {
    used: 0, window: 100000, remaining: 100000, autoCompaction: true,
    threshold: 100000 - reserveTokens, reserve: reserveTokens, keepRecentTokens,
  });
});

test('a local offset without a named time zone stays explicit in both outputs', async t => {
  const { info } = await fixture();
  t.mock.method(Intl.DateTimeFormat.prototype, 'resolvedOptions', () => ({ timeZone: undefined }));
  const { time } = await info();
  assert.equal(time.timezone, null);
  assert.match(time.local, /[+-]\d{2}:\d{2}$/);
});

test('empty scopes, recorded zero and subagent-only usage are distinct', async () => {
  const { sm, info } = await fixture();
  sm.appendMessage(user());
  sm.appendUsage('subagent', 'child', 'model', usage(0));
  const onlyChild = { direct: unknown, subagents: totals(0) };
  assert.deepEqual((await info()).usage, { lastInference: null, sinceInput: onlyChild, session: onlyChild });
  sm.appendMessage(user());
  sm.appendMessage(answer(usage(0)));
  assert.deepEqual((await info()).usage, {
    lastInference: totals(0), sinceInput: { direct: totals(0) }, session: { direct: totals(0), subagents: totals(0) },
  });
});

test('current model, effort, context and effective settings are read anew, not inferred from past responses', async () => {
  const { sm, info, ctx, settings } = await fixture();
  sm.appendMessage(answer(usage(42)));
  sm.appendThinkingLevelChange('low');
  settings.compaction = { enabled: true, reserveTokens: 1234, keepRecentTokens: 7654, modelOverrides: {
    'openai/current': { reserveTokens: 5000, keepRecentTokens: 0 }, 'other/current': { reserveTokens: 0 },
  } };
  ctx.getContextUsage = () => ({ tokens: 95000, contextWindow: 100000, percent: 95 });
  const first = await info();
  assert.deepEqual(first.model, { provider: 'openai', id: 'current', thinking: 'high' });
  assert.deepEqual(first.context, {
    used: 95000, window: 100000, remaining: 5000, autoCompaction: true, threshold: 95000, reserve: 5000, keepRecentTokens: 0,
  });
  assert.equal(first.usage.sinceInput, null);
  ctx.model = { provider: 'other', id: 'current', contextWindow: 200000 };
  ctx.thinkingLevel = 'off';
  ctx.getContextUsage = () => ({ tokens: null, contextWindow: 200000, percent: null });
  sm.appendCompaction('PRIVATE summary', null, 95000);
  const second = await info();
  assert.deepEqual(second.model, { provider: 'other', id: 'current', thinking: 'off' });
  assert.deepEqual(second.context, {
    used: null, window: 200000, remaining: null, autoCompaction: true, threshold: 200000, reserve: 0, keepRecentTokens: 7654,
  });
  assert.deepEqual(second.usage.lastInference, totals(42));
  ctx.getContextUsage = () => ({ tokens: NaN, contextWindow: Infinity, percent: NaN });
  const invalid = await info();
  assert.equal(invalid.context.used, null);
  assert.equal(invalid.context.remaining, null);
  settings.compaction.enabled = false;
  ctx.model = undefined;
  ctx.getContextUsage = () => undefined;
  const missing = await info();
  assert.deepEqual(missing.model, { provider: null, id: null, thinking: 'off' });
  assert.deepEqual(missing.context, {
    used: null, window: null, remaining: null, autoCompaction: false, threshold: null, reserve: 1234, keepRecentTokens: 7654,
  });
});

test('branch scopes survive compaction and navigation; physical totals count each recorded charge exactly once', async t => {
  const start = Date.parse('2026-04-02T03:04:05.000Z');
  t.mock.timers.enable({ apis: ['Date'], now: start });
  const { sm, info } = await fixture();
  sm.appendMessage(user());
  sm.appendMessage(answer(usage(1)));
  t.mock.timers.tick(100000);
  const split = sm.appendMessage(user());
  sm.appendMessage(answer(usage(2)));
  sm.appendUsage('subagent', 'old', 'a', usage(3));
  sm.branchWithSummary(split, 'PRIVATE branch', undefined, false, usage(4));
  sm.appendMessage(answer(usage(8)));
  sm.appendCompaction('PRIVATE first', null, 91000, undefined, true, usage(16));
  sm.appendMessage(answer(usage(32)));
  sm.appendMessage({
    role: 'toolResult', toolName: 'example', toolCallId: 'c1', isError: false, timestamp: Date.now(),
    content: [], usage: usage(64), details: { usage: usage(10000), ownUsage: usage(10000) },
  });
  t.mock.timers.tick(20000);
  const last = sm.appendCompaction('PRIVATE last', null, 87000, undefined, false, usage(128));
  sm.appendUsage('cache_warm', 'openai', 'earlier', usage(256));
  sm.appendUsage('subagent', 'child', 'b', usage(5));
  sm.appendUsage('subagent', 'child', 'c', usage(7));
  sm.appendCustomEntry('agent', { usage: usage(10000) });
  const active = sm.appendCustomMessageEntry('continuation', 'PRIVATE resume', false);
  // The physically newest input, assistant and compaction are all on another branch.
  sm.branch(split);
  t.mock.timers.tick(15000);
  sm.appendMessage(user());
  sm.appendMessage(answer(usage(512)));
  const other = sm.appendCompaction('PRIVATE sibling', null, 60000, undefined, false, usage(1024));
  sm.branch(active);
  const before = structuredClone(sm.getEntries());
  const s = await info();
  assert.equal(sm.getLeafId(), active);
  assert.deepEqual(sm.getEntries(), before);
  assert.deepEqual(s.compactions, { count: 2, last: { timestamp: sm.getEntry(last).timestamp, tokensBefore: 87000 } });
  const session = { direct: totals(2047), subagents: totals(15) };
  assert.deepEqual(s.usage, { lastInference: totals(32), sinceInput: { direct: totals(508), subagents: totals(12) }, session });
  const now = new Date();
  assert.deepEqual(s.time, {
    utc: now.toISOString(), local: s.time.local, timezone: Intl.DateTimeFormat().resolvedOptions().timeZone ?? null,
    sessionStartedAt: new Date(start).toISOString(), sessionDurationSeconds: 135,
    lastUserInputAt: new Date(start + 100000).toISOString(), sinceUserInputSeconds: 35,
  });
  assert.equal(Date.parse(s.time.local), now.getTime());
  const offset = -now.getTimezoneOffset();
  const hhmm = new Date(Math.abs(offset) * 60000).toISOString().slice(11, 16);
  assert.ok(s.time.local.endsWith((offset < 0 ? '-' : '+') + hhmm), s.time.local);
  sm.branch(other);
  const sibling = await info();
  assert.deepEqual(sibling.usage, { lastInference: totals(512), sinceInput: { direct: totals(1536) }, session });
  assert.equal(sibling.compactions.count, 1);
  sm.branch(split);
  assert.deepEqual((await info()).usage, { lastInference: totals(1), sinceInput: { direct: unknown }, session });
  sm.resetLeaf();
  assert.deepEqual((await info()).usage, { lastInference: null, sinceInput: null, session });
});

test('missing and malformed legacy fields stay unknown; neither zero nor an older inference fills gaps', async () => {
  const { sm, info } = await fixture();
  sm.appendMessage(user());
  sm.appendMessage(answer({ input: 17, output: '3', cacheRead: -1, cost: { total: null } }));
  const partial = { ...unknown, input: 17 };
  assert.deepEqual((await info()).usage, {
    lastInference: partial, sinceInput: { direct: partial }, session: { direct: partial },
  });
  sm.appendMessage(answer(usage(2)));
  const next = await info();
  assert.deepEqual(next.usage.lastInference, totals(2));
  assert.deepEqual(next.usage.sinceInput.direct, { ...unknown, input: 19 });
  sm.appendMessage(answer());
  const missing = await info();
  assert.equal(missing.usage.lastInference, null);
  assert.deepEqual(missing.usage.session.direct, unknown);
  sm.appendMessage(answer({ input: NaN, output: 4, cacheWrite: Infinity, cost: { total: 'PRIVATE' } }));
  assert.deepEqual((await info()).usage.lastInference, { ...unknown, output: 4 });
});

test('invalid timestamps and missing compaction metadata do not erase the input boundary', async () => {
  const sm = SessionManager.inMemory();
  const rows = [
    { ...sm.getHeader(), timestamp: 'PRIVATE' },
    { type: 'message', id: 'a', parentId: null, message: { role: 'user', content: 'PRIVATE' } },
    { type: 'compaction', id: 'b', parentId: 'a', firstKeptEntryId: 'b', summary: 'PRIVATE', timestamp: 'PRIVATE' },
  ];
  const f = await fixture(SessionManager.inMemory(sm.getCwd(), undefined, rows));
  f.sm.appendMessage(answer(usage(3)));
  const s = await f.info();
  assert.equal(s.time.sessionStartedAt, null);
  assert.equal(s.time.sessionDurationSeconds, null);
  assert.equal(s.time.lastUserInputAt, null);
  assert.equal(s.time.sinceUserInputSeconds, null);
  assert.deepEqual(s.compactions, { count: 1, last: { timestamp: null, tokensBefore: null } });
  assert.deepEqual(s.usage.sinceInput, { direct: totals(3) });
});

test('long histories are not scanned at startup, serialized or truncated for accounting', async t => {
  const sm = SessionManager.inMemory();
  sm.appendMessage(user());
  const rows = [sm.getHeader(), ...sm.getEntries()];
  const payload = { data: 'PRIVATE'.repeat(10000), toJSON() { assert.fail('serialized historical payload'); } };
  const message = { ...answer(usage(1)), stopReason: 'toolUse',
    content: [{ type: 'toolCall', id: 'tool', name: 'example', arguments: payload }] };
  const timestamp = new Date().toISOString();
  for (let i = 1; i <= 32000; i++) {
    const id = `e${i}`;
    const base = { id, parentId: rows.at(-1).id, timestamp };
    if (i % 285 === 0) rows.push({ ...base, type: 'compaction', firstKeptEntryId: id,
      tokensBefore: i, summary: 'PRIVATE', details: payload });
    else if (i <= 431) rows.push({ ...base, type: 'usage', kind: 'subagent', provider: 'child', model: 'a', usage: usage(2) });
    else rows.push({ ...base, type: 'message', message });
  }
  const { info, ctx, starts } = await fixture(SessionManager.inMemory(sm.getCwd(), undefined, rows));
  const fail = () => assert.fail('startup history scan');
  t.mock.method(ctx, 'getContextUsage', fail);
  for (const name of ['getEntries', 'getBranch', 'getTree', 'buildContextEntries', 'buildSessionProjection']) {
    t.mock.method(ctx.sessionManager, name, fail);
  }
  for (const start of starts) await start({ type: 'session_start', reason: 'resume' }, ctx);
  t.mock.restoreAll();
  const s = await info();
  assert.deepEqual(s.compactions, { count: 112, last: { timestamp, tokensBefore: 31920 } });
  const expected = { direct: totals(32000 - 112 - 430), subagents: totals(860) };
  assert.deepEqual(s.usage, { lastInference: totals(1), sinceInput: expected, session: expected });
  assert.ok(Buffer.byteLength(JSON.stringify(s)) < 2048);
});

test('hidden appends and jumps preserve newest-first costs and the selected parent chain', async () => {
  const { sm, info } = await fixture();
  const bill = n => ({ ...usage(n), cost: { total: n / 10 } });
  const root = sm.appendMessage(user());
  const a = sm.appendMessage(answer(bill(1)));
  const b = sm.appendMessage(answer(bill(2)));
  sm.branch(a);
  const before = await info();
  const c = sm.appendCompaction('PRIVATE sibling', null, 8000, undefined, false, bill(3));
  // One new entry and one parent hop from b to a, but b is NOT the new entry.
  sm.branch(b);
  const after = await info();
  assert.equal(after.usage.session.direct.costUsd, 0.3 + 0.2 + 0.1);
  assert.equal(after.usage.sinceInput.direct.costUsd, 0.2 + 0.1);
  assert.equal(after.compactions.count, 0);
  sm.branch(c);
  sm.appendUsage('subagent', 'child', 'model', usage(7));
  sm.branch(b);
  const visible = await info();
  assert.deepEqual(visible.usage.session.subagents, totals(7));
  assert.deepEqual(visible.usage.sinceInput, after.usage.sinceInput);
  assert.equal(after.usage.session.subagents, undefined);
  assert.equal(before.usage.session.direct.costUsd, 0.2 + 0.1);
  for (const id of [root, c, b, a, c, root]) {
    sm.branch(id);
    const s = await info();
    const branch = sm.getBranch().reverse();
    const charges = branch.map(e => e.message?.usage ?? e.usage).filter(Boolean);
    assert.equal(s.usage.sinceInput.direct.costUsd, charges.length ? charges.reduce((sum, u) => sum + u.cost.total, 0) : null);
    assert.equal(s.compactions.count, branch.filter(e => e.type === 'compaction').length);
    assert.deepEqual(s.usage.session, visible.usage.session);
  }
});
