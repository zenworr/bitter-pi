import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  createAgentSession,
  DefaultResourceLoader,
  SessionManager,
  SettingsManager,
} from '@earendil-works/pi-coding-agent';
import { recall } from '../src/recall.ts';

const user = (content) => ({ role: 'user', content, timestamp: Date.now() });
const call = (name, args) => ({ type: 'toolCall', id: name, name, arguments: args });
const read = async (sessionManager, args, signal) =>
  (await recall.execute('', args, signal, undefined, { sessionManager })).content[0].text;

test('phrase first, then nearby words, then recency; excerpts include the hit', async () => {
  const sm = SessionManager.inMemory();
  const exact = sm.appendMessage(user('x'.repeat(5000) + 'cobalt blue'));
  const near = sm.appendMessage(user('blue and cobalt'));
  const far = sm.appendMessage(user('cobalt ' + 'x'.repeat(200) + ' blue'));
  sm.appendMessage(user('cobalt only'));
  sm.appendCompaction('cut', null, 100);
  const result = await read(sm, { query: 'COBALT blue' });
  assert.deepEqual(
    result.split('\n').map((line) => line.split(' ')[0]),
    [exact, near, far].map((id) => `[${id}`),
  );
  assert.match(result, /cobalt blue/);
  assert(result.length < 1000);
  assert.match(await read(sm, { id: exact }), /x{5000}cobalt blue/);
});

test('search pages do not overlap; expansion pages reconstruct even a single long Unicode line', async () => {
  const sm = SessionManager.inMemory();
  const body = 'a'.repeat(11999) + '🌗' + 'b'.repeat(8500);
  const id = sm.appendMessage(user(body));
  for (let i = 0; i < 10; i++) sm.appendMessage(user(`ticket ${i}`));
  sm.appendCompaction('cut', null, 100);
  for (const search of [{ query: 'ticket' }, { regex: 'TICKET \\d' }]) {
    const first = await read(sm, search);
    assert.match(first, /ticket 9/);
    assert.match(first, /More matches: page 2/);
    assert.doesNotMatch(first, /ticket 1/);
    const last = await read(sm, { ...search, page: 2 });
    assert.match(last, /ticket 1.*\n.*ticket 0/);
    assert.doesNotMatch(last, /More matches|ticket 2/);
  }
  const pages = await Promise.all([1, 2].map((page) => read(sm, { id, page })));
  assert(pages.every((p) => p.isWellFormed()));
  assert.equal(pages.map((p) => p.slice(p.indexOf('\n') + 1)).join(''), body);
  await assert.rejects(read(sm, { id, page: 3 }), /Last page/);
});

test('file hits expand by stable ID, never by opening a path or exposing unrelated arguments', async () => {
  const sm = SessionManager.inMemory();
  const id = sm.appendMessage({
    role: 'assistant',
    timestamp: Date.now(),
    content: [
      { type: 'thinking', thinking: 'hidden' },
      call('bash', { command: 'hidden' }),
      call('write', { path: '/not/on/disk.ts', content: 'first version', private: 'hidden' }),
      call('edit', { path: '/not/on/disk.ts', edits: [{ oldText: 'first', newText: 'second' }] }),
    ],
  });
  const removed = sm.appendMessage({
    role: 'assistant',
    content: [call('write', { path: 'hidden', content: 'hidden' })],
    timestamp: Date.now(),
  });
  const kept = sm.appendMessage(user('hidden'));
  sm.appendCompaction('cut', kept, 100);
  sm.appendContextEdit(removed, null);
  const files = await read(sm, { path: 'DISK.ts' });
  assert.match(files, /write request.*first version/);
  assert.match(files, /edit request.*second/);
  const ids = [...files.matchAll(/\[([^ ]+) /g)].map((m) => m[1]);
  assert.equal(ids.length, 2);
  assert.notEqual(ids[0], ids[1]);
  assert.match(await read(sm, { id: ids[0] }), /\nfirst version$/);
  assert.match(await read(sm, { id: ids[1] }), /Before:\nfirst\nAfter:\nsecond/);
  assert.match(await read(sm, { path: 'disk.ts', regex: 'sec.nd' }), /edit request/);
  assert.match(await read(sm, { query: 'hidden' }), /No matching/);
  assert.match(await read(sm, { regex: 'hidden' }), /No matching/);
  assert.match(await read(sm, { id: `${removed}:1` }), /No matching/);
  sm.appendContextEdit(id, null);
  assert.match(await read(sm, { id: ids[0] }), /No matching/);
});

test('older Pi edit requests are searchable without modifying stored arguments', async () => {
  const sm = SessionManager.inMemory();
  const pair = { oldText: 'x', newText: 'y' };
  const content = [pair, { edits: pair }, { edits: JSON.stringify([pair]) }].map((args, i) =>
    call('edit', { path: `notes-${i}`, ...args }),
  );
  const original = structuredClone(content);
  sm.appendMessage({ role: 'assistant', timestamp: Date.now(), content });
  sm.appendCompaction('cut', null, 100);
  const matches = await read(sm, { regex: 'notes\\-\\d' });
  assert.equal(matches.match(/Before: x After: y/g)?.length, 3);
  assert.deepEqual(content, original);
});

test('previews do not split a surrogate at either end', async () => {
  const sm = SessionManager.inMemory();
  sm.appendMessage(user('🌗' + 'x'.repeat(79) + 'hit' + 'y'.repeat(236) + '🌗'));
  sm.appendCompaction('cut', null, 100);
  const preview = await read(sm, { query: 'hit' });
  assert.match(preview, /hit/);
  assert(preview.isWellFormed());
});

test('a stuck regex is cancellable; bad patterns do not poison later searches', async () => {
  const sm = SessionManager.inMemory();
  sm.appendMessage(user('a'.repeat(10000) + '!'));
  sm.appendCompaction('cut', null, 100);
  await assert.rejects(read(sm, { regex: '[' }), /regular expression/i);
  await assert.rejects(read(sm, { regex: '(a+)+$' }, AbortSignal.timeout(100)), /abort|timeout/i);
  assert.match(await read(sm, { regex: 'a{3}!' }), /aaa!/);
  await assert.rejects(read(sm, { query: 'a', id: 'b' }), /query/);
});

test('Pi restores a recorded removal regardless of the previous schema, honoring exclusions', async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), 'recall-restore-'));
  t.after(() => rm(cwd, { force: true, recursive: true }));
  for (const mode of ['removed', 'same-schema', 'excluded', 'restricted', 'disabled', 'sdk-disabled']) {
    const settingsManager = SettingsManager.inMemory({
      defaultTools: mode === 'disabled' ? ['-recall'] : ['read'],
    });
    const resourceLoader = new DefaultResourceLoader({
      cwd,
      agentDir: cwd,
      settingsManager,
      noExtensions: true,
      additionalExtensionPaths: [join(import.meta.dirname, '../src/index.ts')],
    });
    await resourceLoader.reload();
    const sm = SessionManager.inMemory(cwd);
    const system = { role: 'system', content: '', timestamp: Date.now() };
    const tool = { name: 'read', description: 'stub', parameters: { type: 'object' } };
    const parameters = mode === 'same-schema' ? recall.parameters : tool.parameters;
    sm.appendMessage({ ...system, toolsAdded: [tool, { ...tool, name: 'recall', parameters }] });
    if (mode !== 'sdk-disabled') sm.appendMessage({ ...system, toolsRemoved: [{ name: 'recall' }] });
    const { session } = await createAgentSession({
      cwd,
      agentDir: cwd,
      resourceLoader,
      settingsManager,
      sessionManager: sm,
      excludeTools: mode === 'excluded' ? ['recall'] : undefined,
      tools: mode === 'restricted' ? ['read'] : mode === 'sdk-disabled' ? ['-recall'] : undefined,
    });
    try {
      assert(!session.getActiveToolNames().includes('recall'));
      await session.bindExtensions({ mode: 'rpc' });
      assert(session.getActiveToolNames().includes('read'));
      const enabled = mode === 'removed' || mode === 'same-schema';
      assert.equal(session.getActiveToolNames().includes('recall'), enabled, mode);
      assert.equal(session.systemPrompt.includes('Use recall to check'), enabled);
      if (enabled) {
        sm.appendMessage(user('ARCHIVE-42'));
        sm.appendCompaction('cut', null, 99);
        const tool = session.getToolDefinition('recall');
        const result = await tool.execute('', { regex: 'archive-\\d+' }, undefined, undefined, {
          sessionManager: sm,
        });
        assert.match(result.content[0].text, /ARCHIVE-42/);
      }
    } finally {
      session.dispose();
    }
  }
});
