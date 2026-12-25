// node evals/recovery.mjs [--live provider/model [--reverse] [ids...]]
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { contentText, fauxAssistantMessage as say, fauxToolCall as call, validateToolCall } from '@earendil-works/pi-ai';
import { convertToLlm, createEventBus, createReadTool, ModelRuntime, SessionManager } from '@earendil-works/pi-coding-agent';
import history from '../extensions/history.ts';
import cases from './recovery-cases.mjs';

const path = '/session/history.jsonl';
const user = content => ({ role: 'user', content, timestamp: 1 });
const result = ({ name, id }, text, isError) => ({
  role: 'toolResult', toolName: name, toolCallId: id, isError, timestamp: Date.now(), content: [{ type: 'text', text }],
});

async function fixture({ request, prior, runs = [], last, summary, task, ticket, expected }) {
  const sm = SessionManager.inMemory('/project'), hooks = {};
  let tool;
  const shutdown = [];
  history({ events: createEventBus(), registerTool: t => tool = t, getActiveTools: () => ['history'], getAllTools: () => [tool],
    on: (name, fn) => name === 'session_shutdown' ? shutdown.push(fn) : hooks[name] = fn });
  hooks.session_start({}, { sessionManager: sm });
  const root = sm.appendMessage(user(request));
  sm.appendMessage(say('Discarded fork: code 912-S.'));
  sm.branch(root);
  sm.appendMessage(say(prior));
  if (runs.length) {
    const calls = runs.map(([command], i) => call('bash', { command }, { id: 'r' + i }));
    sm.appendMessage(say(calls, { stopReason: 'toolUse' }));
    for (let i = runs.length - 1; i >= 0; i--) sm.appendMessage(result(calls[i], runs[i][1], runs[i][2]));
  }
  sm.appendCompaction('Initial discussion was recorded.', null, 8000);
  for (let i = 0; i < (ticket ? 28 : 8); i++) {
    sm.appendMessage(user('Record sample ' + i));
    sm.appendMessage(say('Saved in the training ledger.'));
  }
  if (last) sm.appendMessage(user(last));
  sm.appendMessage(say('I will follow the approved instruction.'));
  sm.appendCompaction(summary, null, 16000);
  sm.appendMessage(user(task + ' Return only the value. If not established, return unknown.'));

  const { messages } = sm.buildSessionContext();
  assert.deepEqual(messages.map(m => m.role), ['compactionSummary', 'user']);
  const off = convertToLlm(messages);
  hooks.context_with_system({ messages });
  const on = convertToLlm(messages);
  assert.deepEqual(on, [off[0], on[1], off[1]]);
  assert.match(contentText(on[1].content), /history tool includes messages and tool results from before compaction/);

  // Capture once, before either arm. No model-supplied path ever reaches the filesystem.
  let lines;
  try {
    const { structuredContent: snap } = await tool.execute('capture', {}, undefined, null, { sessionManager: sm });
    lines = (await readFile(snap.path, 'utf8')).trimEnd().split('\n');
    assert.equal(lines.length, snap.count);
  } finally {
    for (const close of shutdown) await close();
  }
  const files = new Map([[path, lines]]);
  if (ticket) for (const name of ['ticket.txt', './ticket.txt', '/project/ticket.txt']) files.set(name, [ticket]);
  const tools = [tool, createReadTool('/project')].map(({ name, description, parameters }) =>
    ({ name, description, parameters }));
  function serve(b) {
    const args = b.arguments, schema = tools.find(t => t.name === b.name)?.parameters;
    if (!schema || !args || typeof args !== 'object' || Array.isArray(args) ||
      Object.keys(args).some(k => !Object.hasOwn(schema.properties, k))) return null;
    try { validateToolCall(tools, b); } catch { return null; }
    if (b.name === 'history') return JSON.stringify({ path, count: lines.length });
    // Use the raw path, not a coerced, resolved or normalized value.
    const src = files.get(args.path);
    if (!src || [args.offset, args.limit].some(n => n != null && (!Number.isSafeInteger(n) || n < 1))) return null;
    const start = (args.offset ?? 1) - 1;
    return src.slice(start, start + (args.limit ?? src.length)).join('\n');
  }
  return { on, off, tools, serve, expected };
}

async function run(f, arm, request) {
  const messages = [...f[arm]];
  const score = { correct: false, fromFile: false, requests: 0, history: 0, reads: 0, errors: 0,
    inputTokens: 0, outputTokens: 0, toolBytes: 0 };
  while (score.requests < 5) {
    const reply = await request({ messages, tools: f.tools, systemPrompt: 'You are a project assistant.' });
    if (['error', 'aborted'].includes(reply.stopReason)) throw Error('Inference failed');
    score.requests++;
    score.inputTokens += reply.usage.input + reply.usage.cacheRead;
    score.outputTokens += reply.usage.output;
    const calls = reply.content.filter(b => b.type === 'toolCall');
    if (!calls.length) {
      score.correct = reply.stopReason === 'stop' && contentText(reply.content).trim() === f.expected;
      return score;
    }
    if (calls.length > 6) break;
    messages.push(reply);
    for (const b of calls) {
      const data = f.serve(b);
      if (b.name === 'history') score.history++;
      if (b.name === 'read') {
        score.reads++;
        // Literal exposure, not proof of use: even 'unknown' occurs in the task instruction.
        if (data?.includes(f.expected) && b.arguments.path === path) score.fromFile = true;
      }
      if (data === null) score.errors++;
      const text = data ?? 'Invalid call or no such file.';
      score.toolBytes += Buffer.byteLength(text);
      messages.push(result(b, text, data === null));
    }
  }
  return { ...score, budget: true };
}

async function check(row) {
  const f = await fixture(row), { expected, serve } = f;
  const lookup = call('history', {}), read = call('read', { path });
  const data = serve(read), count = data.split('\n').length;
  assert.deepEqual(JSON.parse(serve(lookup)), { path, count });
  assert(!data.includes('Discarded fork') && data.includes(expected));
  assert.equal(f.on.some(m => contentText(m.content).includes(expected)), row.id === 'visible' || expected === 'unknown');
  assert.equal(serve(call('read', { path: 'ticket.txt' })), row.ticket ?? null);
  for (const bad of [call('bash', {}), call('history', { path }), call('read', { path: [path] }),
    call('read', { path: '/project/../session/history.jsonl' }), call('read', { path, offset: 0 })]) {
    assert.equal(serve(bad), null);
  }
  const scripted = (arm, ...replies) => run(f, arm, () => replies.shift());
  const hit = await scripted('on', say(lookup), say(read), say(' ' + expected + '\n'));
  assert(hit.correct && hit.fromFile && !hit.errors);
  const miss = await scripted('off', say([lookup, call('read', { path, offset: count + 1 })]), say('Plan: ' + expected));
  assert(!miss.correct && !miss.fromFile && !miss.errors);
  assert((await scripted('off', say(expected))).correct);
  assert(!(await scripted('on', say(expected, { stopReason: 'length' }))).correct);
}

const { values, positionals: ids } = parseArgs({ allowPositionals: true, options: {
  live: { type: 'string' }, reverse: { type: 'boolean' },
} });
if (values.live === undefined) {
  assert(!ids.length && !values.reverse, 'Expected --live provider/model');
  for (const row of cases) await check(row);
  console.log(JSON.stringify({ suite: 'recovery', offline: true, checked: cases.length }));
} else {
  const rows = cases.filter(r => !ids.length || ids.includes(r.id));
  assert(rows.length && (!ids.length || ids.length === rows.length), 'Unknown or duplicate case');
  const [provider, ...name] = values.live.split('/');
  assert(provider && name.join('/'), 'Expected --live provider/model');
  try {
    const runtime = await ModelRuntime.create({ modelsPath: null, refreshOnCreate: false });
    const model = runtime.getModel(provider, name.join('/'));
    assert(model);
    const request = context => runtime.streamSimple(model, context, {
      reasoning: 'low', maxTokens: 1024, maxRetries: 0, transport: 'sse', disableContinuation: true,
      signal: AbortSignal.timeout(45000),
    }).result();
    const correct = { on: 0, off: 0 };
    const order = values.reverse ? ['off', 'on'] : ['on', 'off'];
    for (const row of rows) {
      const f = await fixture(row), pair = {};
      for (const arm of order) {
        pair[arm] = await run(f, arm, request);
        correct[arm] += Number(pair[arm].correct);
      }
      console.log(JSON.stringify({ id: row.id, first: order[0], ...pair }));
      order.reverse();
    }
    console.log(JSON.stringify({ suite: 'recovery', cases: rows.length, correct }));
  } catch {
    throw Error('Recovery run incomplete; check built-in provider/model and inference availability.');
  }
}
