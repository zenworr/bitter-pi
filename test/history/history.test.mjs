import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { access, chmod, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { setImmediate as tick } from 'node:timers/promises';
import { SessionManager } from '@earendil-works/pi-coding-agent';
import { fixture, user, assistant, result } from './history-fixture.mjs';
import history, { historyFiles } from '../../src/history/index.ts';

const missing = (path) => assert.rejects(access(path), { code: 'ENOENT' });
async function read({ path, count }) {
  const data = await readFile(path, 'utf8');
  const rows = data
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line));
  assert.equal(rows.length, count);
  return rows;
}
function setup(t, ms) {
  const sm = SessionManager.inMemory();
  const files = historyFiles(ms);
  t.after(() => files.reset());
  return { sm, files, get: signal => files.get(sm, signal) };
}

test('a script with slashes in its ID shares the direct export until settlement', async (t) => {
  const ctx = { sessionManager: SessionManager.inMemory() };
  ctx.sessionManager.appendMessage(user('message'));
  let current;
  const handlers = {};
  history({
    on(name, fn) { (handlers[name] ??= []).push(fn); },
    events: { emit(name, request) {
      assert.equal(name, 'bitter-pi:history');
      current = request.source.current;
      request.joined = true;
    } },
  });
  const emit = async (name, event = {}) => {
    for (const fn of handlers[name] ?? []) await fn(event, ctx);
  };
  t.after(() => emit('session_shutdown'));
  await emit('session_start');
  const code = { toolName: 'codemode', toolCallId: 'outer/code' };
  await emit('tool_execution_start', code);
  const direct = await current(ctx);
  const nested = await current(ctx);
  await emit('tool_execution_end', code);
  assert.deepEqual(nested, direct);
  await access(direct.path);
  await emit('agent_end');
  await access(direct.path);
  await emit('agent_settled', { aborted: true });
  await missing(direct.path);
  const fresh = await current(ctx);
  await emit('session_tree');
  await missing(fresh.path);
  const last = await current(ctx);
  await emit('session_shutdown');
  await missing(last.path);
});

test('real Code Mode uses one snapshot with read and bash, no history in the next request', async (t) => {
  const f = await fixture(async (sm, cwd) => {
    await writeFile(join(cwd, 'sample.txt'), '17');
    sm.appendMessage(user('old-private-marker'));
    sm.appendMessage(
      assistant([
        { type: 'thinking', thinking: 'never-show' },
        {
          type: 'toolCall',
          id: 'w1',
          name: 'write',
          arguments: { path: 'sample.txt', content: '12' },
          thoughtSignature: 'do-not-show',
        },
        { type: 'toolCall', id: 'b1', name: 'bash', arguments: { command: 'marker-command' } },
      ]),
    );
    sm.appendMessage({ ...result('write', 'ok', 'w1'), details: { other: 'internal-marker' } });
    sm.appendMessage(user('latest-secret-marker'));
  });
  t.after(f.close);
  assert.match((await f.run(`return await api('history')`)).text, /history/);
  const r = await f.run(`
    const [a,b]=await Promise.all([tools.history({}),tools.history({})]);
    if(a.path!==b.path) throw Error('export repeated');
    const raw=await tools.read({path:a.path});
    if(['never-'+'show','do-not-'+'show','internal-'+'marker'].some(x=>raw.includes(x))) throw Error('isolation');
    const rows=raw.trim().split('\\n').map(line=>JSON.parse(line));
    const change=rows.find(x=>x.tool==='write' && x.role==='toolCall');
    const receipt=rows.find(x=>x.role==='toolResult' && x.callId===change.callId);
    const [current, version]=await Promise.all([tools.read({path:change.arguments.path}),tools.bash({command:'printf test-ok'})]);
    if(!rows.some(r=>r.arguments?.command==='marker-'+'command')) throw Error('missing command');
    return {delta:Number(current)-Number(change.arguments.content), ok:!receipt.error, users:rows.filter(r=>r.role==='user').length,check:version.output};
  `);
  assert.match(r.text, /"delta":5,"ok":true,"users":4,"check":"test-ok"/);
  assert.equal(
    JSON.stringify(r.sent).match(/The history tool includes messages and tool results from before compaction/g)?.length,
    1,
  );
  assert.doesNotMatch(JSON.stringify(r.sent), /old-private-marker|latest-secret-marker/);
  const last = f.session.messages.findLast((m) => m.role === 'toolResult');
  assert.deepEqual(last.nestedCalls.calls.map((c) => c.name).sort(), [
    'bash',
    'history',
    'history',
    'read',
    'read',
  ]);
  assert.doesNotMatch(JSON.stringify(last), /old-private-marker|latest-secret-marker/);
});

test('a single factual availability note without tool recipes', async (t) => {
  const f = await fixture((sm) => sm.appendMessage(user('example')));
  t.after(f.close);
  assert.equal(f.session.getActiveToolNames().filter((n) => n === 'history').length, 1);
  const { sent, text } = await f.run("return await api('history')");
  const prompt = f.session.systemPrompt + JSON.stringify(sent);
  assert.equal(prompt.match(/The history tool includes messages and tool results from before compaction/g)?.length, 1);
  assert.match(text, /oldest first/);
  assert.match(text, /Path expires at run end.*refresh can extend or replace.*at export time/);
  assert.doesNotMatch(text, /script end/);
  assert.match(text, /read-only JSONL/i);
  assert.match(text, /messages, tool calls and results from before compaction/i);
  assert.match(text, /callId.*toolCall.*toolResult/);
  assert.match(text, /nestedCalls.*status.*arguments.*not results.*partial.*complete: false/);
  assert.match(text, /compaction.*native.*text.*tokensBefore/);
  assert.doesNotMatch(text, /\b(?:python|jq|node|rg|bash)\b/i);
});

test('branch rows omit parent links and preserve empty messages and block positions', async (t) => {
  const { sm, get } = setup(t);
  const u = sm.appendMessage(user([{ type: 'image', data: 'hidden', mimeType: 'image/png' }]));
  const a = sm.appendMessage(assistant([
    { type: 'text', text: ' ' },
    { type: 'thinking', thinking: 'hidden' },
    { type: 'text', text: 'after' },
  ]));
  const c = sm.appendCustomMessageEntry('note', '', true);
  const rows = await read(await get());
  assert.deepEqual(rows.map(({ id, text }) => [id, text]), [[u, ''], [a + ':1', ' '], [a + ':3', 'after'], [c, '']]);
  assert(rows.every((row) => !('parentId' in row)));
  assert.doesNotMatch(JSON.stringify(rows), /hidden/);
});

test('whole branch in chronological order across compactions, edits and navigation', async (t) => {
  const { sm, files, get } = setup(t);
  const root = sm.appendMessage(user('first'));
  const sibling = sm.appendMessage(user('sibling'));
  sm.branch(root);
  const hidden = sm.appendMessage(user('redacted'));
  sm.appendContextEdit(hidden, null);
  const old = sm.appendMessage(user('old'));
  const tail = sm.appendMessage(user('tail'));
  const first = sm.appendCompaction('private summary', tail, 100, { metadata: 'private' }, true);
  const cut = (id, method, tokensBefore) => ({
    id, timestamp: sm.getEntry(id).timestamp, role: 'compaction', method, tokensBefore,
  });
  const rows = async () => {
    const data = await read(await get());
    await files.close();
    return data.map((x) => x.role === 'user' ? x.text : x);
  };
  assert.deepEqual(await rows(), ['first', 'old', 'tail', cut(first, 'text', 100)]);
  sm.appendContextEdit(old, null);
  assert.deepEqual(await rows(), ['first', 'tail', cut(first, 'text', 100)]);
  const second = sm.appendCompaction('private', null, 200, {
    native: 'private route', window: { item: { encrypted_content: 'sealed' }, users: ['private prompt'] },
  }, true);
  sm.appendCustomEntry('native-compaction:handoff', { id: second, summary: 'private handoff' });
  assert.deepEqual(await rows(), ['first', 'tail', cut(first, 'text', 100), cut(second, 'native', 200)]);
  sm.branch(sibling);
  assert.deepEqual(await rows(), ['first', 'sibling']);
  const other = sm.appendCompaction('other', null, 0);
  assert.deepEqual(await rows(), ['first', 'sibling', cut(other, 'text', 0)]);
});

test('before any cut, preserve interleaved text and arbitrary arguments, without private blocks or excluded commands', async (t) => {
  const { sm, get, files } = setup(t);
  const args = { instructions: 'Investigate', settings: { paths: ['a', 'b'], count: 2 }, flag: false };
  sm.appendMessage(
    assistant([
      { type: 'text', text: 'before' },
      { type: 'thinking', thinking: 'hidden' },
      {
        type: 'toolCall',
        name: 'unknown',
        namespace: 'example',
        arguments: args,
        id: 'c',
        thoughtSignature: 'hidden',
      },
      { type: 'text', text: 'after' },
    ]),
  );
  const cmd = {
    role: 'bashExecution',
    command: 'echo hi',
    output: 'hi',
    exitCode: 0,
    cancelled: false,
    truncated: false,
    timestamp: Date.now(),
  };
  sm.appendMessage({ ...cmd, command: 'hidden', excludeFromContext: true });
  sm.appendMessage(cmd);
  sm.appendCustomMessageEntry('note', 'hidden', false);
  sm.appendCustomMessageEntry('note', 'visible', true, { private: 'hidden' });
  const rows = await read(await get());
  assert.deepEqual(
    rows.map((r) => r.role),
    ['assistant', 'toolCall', 'assistant', 'bashExecution', 'custom'],
  );
  assert.deepEqual(
    rows.map((r) => r.text),
    ['before', undefined, 'after', 'hi', 'visible'],
  );
  assert.deepEqual(rows[1].arguments, args);
  assert.equal(rows[1].namespace, 'example');
  assert.equal(new Set(rows.map((r) => r.id)).size, rows.length);
  assert.doesNotMatch(JSON.stringify(rows), /hidden/);
  await files.close();
  sm.appendMessage(result('unknown', 'completed', 'c'));
  const updated = await read(await get());
  assert.deepEqual(updated.slice(0, -1), rows);
  assert.equal(updated.at(-1).callId, rows[1].callId);
});

test('a malformed call retains the submitted argument error', async (t) => {
  const { sm, get } = setup(t);
  const argumentsError = 'Invalid JSON: {"key":';
  sm.appendMessage(
    assistant([{ type: 'toolCall', id: 'invalid', name: 'example', arguments: {}, argumentsError }]),
  );
  assert.equal((await read(await get()))[0].argumentsError, argumentsError);
});

test('warm reads tolerate concurrent appends without walking the archive; paths stay private and expire', async (t) => {
  const { sm, files, get } = setup(t);
  for (let i = 0; i < 2000; i++) sm.appendMessage(user('record ' + i));
  sm.appendCompaction('cut', null, 100);
  const first = await get();
  const info = await stat(first.path);
  assert.equal(info.mode & 0o777, 0o400);
  assert.equal((await stat(dirname(first.path))).mode & 0o777, 0o700);
  await files.close();
  await missing(first.path);
  sm.appendMessage(user('uncompacted chat'));
  const lookup = sm.getEntry.bind(sm);
  let visited = 0;
  sm.getEntry = (id) => {
    visited++;
    return lookup(id);
  };
  const building = get();
  sm.appendCustomEntry('agent', { state: 'running' });
  sm.appendMessage(user('during export'));
  const next = await building;
  assert.notEqual(first.path, next.path);
  assert.equal((await stat(next.path)).ino, info.ino);
  assert(visited <= 5, `walked ${visited} entries`);
  assert.equal(next.count, 2002);
  assert.equal((await read(next)).at(-1).text, 'uncompacted chat');
  assert.equal((await stat(next.path)).mode & 0o777, 0o400);
  await files.close();
  await missing(next.path);
  assert.equal((await read(await get())).at(-1).text, 'during export');
});

test('only edits reaching cached rows require a full walk', async (t) => {
  const { sm, files, get } = setup(t);
  for (let i = 0; i < 100; i++) sm.appendCompaction('cut', null, 100);
  const original = sm.appendMessage(user('original'));
  await get();
  await files.close();
  const hidden = sm.appendMessage(user('hidden'));
  sm.appendCompaction('cut', null, 100);
  const custom = sm.appendCustomMessageEntry('note', 'private', true);
  sm.appendContextEdit(hidden, null);
  sm.appendContextEdit(custom, { content: 'replacement' });
  const tail = sm.appendMessage(user('tail'));
  const lookup = sm.getEntry.bind(sm);
  let visits = 0;
  sm.getEntry = (id) => { visits++; return lookup(id); };
  const warm = await get();
  assert(visits <= 6, `walked ${visits} entries`);
  const rows = await read(warm);
  assert.deepEqual(rows.slice(100).map((r) => r.text), ['original', undefined, 'tail']);
  const independent = historyFiles();
  t.after(independent.reset);
  const cold = await independent.get(sm);
  assert.deepEqual(await readFile(warm.path), await readFile(cold.path));
  await independent.reset();
  await files.close();
  const recent = sm.appendMessage(user('recent'));
  for (const id of [original, tail, recent]) sm.appendContextEdit(id, null);
  assert.deepEqual(await read(await get()), rows.filter((r) => r.role === 'compaction'));
});

test('concurrent waiters share one validation, then a later export advances their file', async (t) => {
  const { sm, get } = setup(t);
  const root = sm.appendMessage(user('root'));
  const pending = Promise.all([get(), get(), get()]);
  for (let i = 0; i < 100; i++) sm.appendMessage(user('during export'));
  const lookup = sm.getEntry.bind(sm);
  let visits = 0;
  sm.getEntry = (id) => { visits++; return lookup(id); };
  const [a, b, c] = await pending;
  assert.deepEqual([b, c], [a, a]);
  assert.equal(a.count, 1);
  assert(visits <= 101, `walked ${visits} entries`);
  const prefix = await read(a);
  sm.appendMessage(user('later'));
  const latest = await get();
  assert.equal(latest.path, a.path);
  assert.equal(latest.count, 102);
  assert.deepEqual((await read(latest)).slice(0, a.count), prefix);
  sm.branch(root);
  sm.appendMessage(user('fork'));
  const fork = await get();
  await missing(a.path);
  assert.deepEqual((await read(fork)).map((r) => r.text), ['root', 'fork']);
  sm.appendContextEdit(root, null);
  assert.deepEqual((await read(await get())).map(r => r.text), ['fork']);
  await missing(fork.path);
});

test('concurrent large refreshes preserve the first reader’s prefix and each call’s count', async t => {
  const { sm, get } = setup(t);
  sm.appendMessage(user('base'));
  const base = await get();
  const prefix = await readFile(base.path, 'utf8');
  const large = 'é'.repeat(1024 * 1024);
  sm.appendMessage(user(large));
  const first = get();
  sm.appendMessage(user('last'));
  const [a, b, raw] = await Promise.all([first, get(), readFile(base.path, 'utf8')]);
  assert(raw.startsWith(prefix));
  assert.deepEqual(a, { path: base.path, count: 2 });
  assert.deepEqual(b, { path: base.path, count: 3 });
  assert.deepEqual((await read(b)).map(row => row.text), ['base', large, 'last']);
});

test('direct refresh stops at its invocation leaf even when queued', async (t) => {
  const { sm, get } = setup(t);
  sm.appendMessage(user('first'));
  const first = await get();
  sm.appendMessage(user('second'));
  const pending = get();
  sm.appendMessage(user('third'));
  const next = await pending;
  assert.equal(next.path, first.path);
  assert.deepEqual((await read(next)).map((r) => r.text), ['first', 'second']);
  assert.equal((await get()).count, 3);
});

test('an invalidated direct read does not discard its queued successor’s prefix', async (t) => {
  const { sm, get } = setup(t);
  sm.appendMessage(user('base'));
  const first = get();
  const hidden = sm.appendMessage(user('hidden'));
  sm.appendContextEdit(hidden, null);
  sm.appendMessage(user('tail'));
  const next = get();
  const [, file] = await Promise.all([assert.rejects(first, /changed/), next]);
  assert.deepEqual((await read(file)).map((r) => r.text), ['base', 'tail']);
});

test('a sibling branch or reset during export invalidates the snapshot', async (t) => {
  const { sm, files, get } = setup(t);
  const root = sm.appendMessage(user('root'));
  sm.appendMessage(user('abandoned'));
  const pending = get();
  sm.branch(root);
  sm.appendMessage(user('sibling'));
  await assert.rejects(pending, /changed/);
  const current = await get();
  assert.equal((await read(current)).at(-1).text, 'sibling');
  const other = get();
  await Promise.all([assert.rejects(other, /abort/i), files.reset()]);
  await missing(current.path);
});

test('concurrent runs isolate files; tampering or deletion only affects the owning run', async (t) => {
  const { sm, files, get } = setup(t);
  const other = historyFiles();
  t.after(other.reset);
  sm.appendMessage(user('pristine'));
  sm.appendCompaction('cut', null, 1);
  const [a, b] = await Promise.all([get(), other.get(sm)]);
  assert.notEqual((await stat(a.path)).ino, (await stat(b.path)).ino);
  await chmod(a.path, 0o600);
  await writeFile(a.path, 'tampered');
  assert.equal((await read(b))[0].text, 'pristine');
  await files.close();
  const c = await get();
  assert.equal((await read(c))[0].text, 'pristine');
  await rm(c.path);
  await files.close();
  assert.equal((await read(await get()))[0].text, 'pristine');
  await files.close();
  await missing(a.path);
  await access(b.path);
  await other.close();
  await missing(b.path);
});

test('shared files are checked for same-size tampering and deletion on refresh', async (t) => {
  const { sm, get } = setup(t);
  const empty = await get();
  sm.appendMessage(user('original'));
  const a = await get();
  await missing(empty.path);
  assert.equal(a.count, 1);
  assert.equal(empty.count, 0);
  const original = await readFile(a.path, 'utf8');
  await chmod(a.path, 0o600);
  await writeFile(a.path, original.replace('original', 'tampered'));
  await chmod(a.path, 0o400);
  sm.appendMessage(user('later'));
  const [b, c] = await Promise.all([get(), get()]);
  assert.deepEqual(b, c);
  await missing(a.path);
  assert((await readFile(b.path, 'utf8')).startsWith(original));
  await rm(b.path);
  assert.deepEqual((await read(await get())).map((r) => r.text), ['original', 'later']);
});

test('a JSON row exactly as large as the buffer still gets its newline', async (t) => {
  const { sm, get } = setup(t);
  const { id, timestamp, message } = sm.getEntry(sm.appendMessage(user('')));
  const overhead = Buffer.byteLength(JSON.stringify({ id, timestamp, role: 'user', text: '' }));
  message.content = 'x'.repeat(8192 - overhead);
  sm.appendMessage(user('next'));
  assert.deepEqual((await read(await get())).map((r) => r.text), [message.content, 'next']);
  const large = sm.getEntry(sm.appendMessage(user('')));
  large.message.content = 'x'.repeat(512 * 1024 - overhead);
  for (let i = 0; i < 16; i++) sm.appendMessage(user('next'));
  const rows = await read(await get());
  assert.equal(rows[2].text, large.message.content);
  assert.equal(rows[3].text, 'next');
});

test('UTF-8, large lines and edit requests round-trip across byte batches', async (t) => {
  const { sm, get } = setup(t);
  const body = 'a🌗\n"\\é'.repeat(160000);
  sm.appendMessage(user('first'));
  sm.appendMessage(result('read', body, 'huge'));
  const edits = [{ oldText: 'b', newText: 'c' }];
  sm.appendMessage(
    assistant([
      { type: 'toolCall', id: 'e', name: 'edit', arguments: { path: 'a', edits: JSON.stringify(edits) } },
    ]),
  );
  for (let i = 0; i < 2000; i++) sm.appendMessage(user('t\n\t🦊' + i + 'α'.repeat(110)));
  sm.appendCompaction('cut', null, 1);
  const rows = await read(await get());
  assert.equal(rows.length, 2004);
  assert.equal(rows[0].text, 'first');
  assert.equal(rows[1].text, body);
  assert.deepEqual(rows[2].arguments, { path: 'a', edits: JSON.stringify(edits) });
});

test('no eager export; a failed script leaves the path readable until settlement', async (t) => {
  let path, readAfterFailure;
  const observe = (pi) =>
    pi.on('tool_execution_end', (e) => {
      if (e.toolName === 'history') path = e.result.structuredContent.path;
    });
  const f = await fixture((sm) => sm.appendMessage(user('archive text')), [observe], {
    respond(ctx) {
      if (ctx.messages.at(-1)?.isError) readAfterFailure = readFileSync(path, 'utf8');
    },
  });
  t.after(f.close);
  await f.run('return 42');
  assert.equal(path, undefined);
  await assert.rejects(
    f.run('await tools.history({}); throw Error("intentional failure")'),
    /intentional failure/,
  );
  assert.match(readAfterFailure, /archive text/);
  await missing(path);
});

test('cancellation or edit during a build does not publish a stale file; later calls can retry', async (t) => {
  const { sm, files, get } = setup(t);
  const target = sm.appendMessage(user('no longer visible'));
  for (let i = 0; i < 2500; i++) sm.appendMessage(user('x'.repeat(1500)));
  sm.appendCompaction('cut', null, 100);
  const signal = new AbortController();
  const pending = get(signal.signal);
  const other = get();
  await tick();
  signal.abort();
  await assert.rejects(pending, /abort/i);
  assert.equal((await other).count, 2502);
  await files.reset();
  const retry = get();
  await tick();
  sm.appendContextEdit(target, null);
  await assert.rejects(retry, /changed/);
  assert.equal((await get()).count, 2501);
});

test('cancelling the first waiter spares siblings and queued direct refreshes', async (t) => {
  const { sm, get } = setup(t);
  sm.appendMessage(user('one'));
  const cold = new AbortController();
  const a = get(cold.signal);
  const b = get();
  cold.abort();
  await assert.rejects(a, /abort/i);
  assert.equal((await b).count, 1);
  const first = await get();
  const active = new AbortController();
  sm.appendMessage(user('two'));
  const refresh = get(active.signal);
  sm.appendMessage(user('three'));
  const queued = get();
  active.abort();
  await assert.rejects(refresh, /abort/i);
  const last = await queued;
  assert.equal(last.path, first.path);
  assert.deepEqual((await read(last)).map((r) => r.text), ['one', 'two', 'three']);
});

test('warm cancellation and shared waiter cancellation do not orphan the active file', async (t) => {
  const { sm, files, get } = setup(t);
  sm.appendMessage(user('archived'));
  sm.appendCompaction('cut', null, 1);
  await get();
  await files.close();
  const a = new AbortController();
  const warm = get(a.signal);
  a.abort();
  await assert.rejects(warm, /abort/i);
  const success = get();
  const b = new AbortController();
  const waiter = get(b.signal);
  b.abort();
  await assert.rejects(waiter, /abort/i);
  const file = await success;
  assert.equal((await read(file))[0].text, 'archived');
  const closing = files.close();
  await files.reset();
  await missing(file.path);
  await closing;
});

test('idle expiry forces a fresh walk without expiring an active file', async (t) => {
  const { sm, files, get } = setup(t, 30);
  sm.appendMessage(user('archived'));
  sm.appendCompaction('cut', null, 99);
  const active = await get();
  await new Promise((resolve) => setTimeout(resolve, 70));
  await access(active.path);
  await files.close();
  await new Promise((resolve) => setTimeout(resolve, 70));
  const lookup = sm.getEntry.bind(sm);
  let visits = 0;
  sm.getEntry = (id) => {
    visits++;
    return lookup(id);
  };
  await get();
  assert(visits > 0);
});

for (const name of ['history', 'codemode']) test(`${name} export stays readable through automatic retry, then expires at settlement`, async t => {
  const requests = [];
  const f = await fixture(sm => sm.appendMessage(user('before-cut')), [], {
    respond(ctx) {
      requests.push(ctx.messages);
      if (requests.length === 1) {
        const args = name === 'history' ? {} : { code: 'return await tools.history()' };
        return assistant([{ type: 'toolCall', id: 'h', name, arguments: args }]);
      }
      if (requests.length === 2) return { ...assistant([]), stopReason: 'error', errorMessage: '529 overloaded' };
      if (requests.length === 3) {
        const receipt = ctx.messages.find(m => m.role === 'toolResult');
        const { path } = JSON.parse(receipt.content.at(-1).text);
        return assistant([{ type: 'toolCall', id: 'r', name: 'read', arguments: { path } }]);
      }
    },
  });
  t.after(f.close);
  await f.session.prompt('retry');
  assert.equal(requests.length, 4);
  const [receipt, result] = f.session.messages.filter(m => m.role === 'toolResult');
  assert.match(result.content[0].text, /before-cut/);
  await missing(JSON.parse(receipt.content.at(-1).text).path);
});

test('a namesake SDK tool gets no transcript reminder or History lifetime restrictions', async t => {
  let checkParallel = false;
  const f = await fixture(sm => sm.appendMessage(user('old')), [], {
    respond() {
      if (!checkParallel) return;
      checkParallel = false;
      return assistant([
        { type: 'toolCall', id: '', name: 'codemode', arguments: { code: 'return 1' } },
        { type: 'toolCall', id: 'parcel', name: 'history', arguments: {} },
      ]);
    },
    customTools: [{ name: 'history', label: 'Parcel', description: 'Parcel tracking',
      parameters: { type: 'object', properties: {} }, execute: async () => ({ content: [] }) }],
  });
  t.after(f.close);
  const { text, sent } = await f.run("return await api('history')");
  assert.match(text, /Parcel tracking/);
  assert.doesNotMatch(JSON.stringify(sent), /The history tool includes/);
  checkParallel = true;
  await f.session.prompt('track');
  assert.equal(f.session.messages.find(m => m.toolCallId === 'parcel').isError, false);
});
