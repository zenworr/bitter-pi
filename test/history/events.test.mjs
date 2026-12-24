import assert from 'node:assert/strict';
import test from 'node:test';
import { createEventBus, SessionManager } from '@earendil-works/pi-coding-agent';
import { fixture, user } from './history-fixture.mjs';
import { registerHistory } from '../../src/shared/history-tool.ts';

const EXPORTED = 'bitter-pi:history:exported';

test('a downstream extension hears each Code Mode export once, before the tool ends, also after reload', async t => {
  const log = [];
  const f = await fixture(async sm => { sm.appendMessage(user('private-marker')); }, [pi => {
    pi.events.on(EXPORTED, event => { log.push(event); });
    pi.on('tool_execution_end', e => { if (e.toolName === 'history') log.push('end'); });
  }]);
  t.after(f.close);
  await f.run('return 1');
  assert.deepEqual(log, [], 'no export, no event');
  await f.run('const a = await tools.history(); const b = await tools.history(); return [a.count, b.count]');
  const sessionId = f.sm.getSessionId();
  assert.deepEqual(log.map(e => e === 'end' ? e : Object.keys(e)), Array(2).fill([['sessionId', 'source', 'count'], 'end']).flat());
  for (const e of log.filter(e => e !== 'end')) {
    assert.equal(e.sessionId, sessionId);
    assert.equal(e.source, 'current');
    assert(Number.isInteger(e.count) && e.count > 0);
  }
  log.length = 0;
  await f.session.reload();
  await f.run('return (await tools.history()).count');
  assert.equal(log.filter(e => e !== 'end').length, 1);
});

test('cancellation after the read resolves but before the tool resumes emits nothing', async () => {
  const events = createEventBus(), log = [];
  const sessionManager = SessionManager.inMemory();
  const controller = new AbortController();
  let tool;
  events.on(EXPORTED, e => { log.push(e); });
  registerHistory({ events, on() {}, registerTool: t => { tool = t; } }, { sessionManager }, {
    current: () => ({ then(resolve) { resolve({ path: '/private/current', count: 1 }); controller.abort(); } }),
  });
  await assert.rejects(tool.execute('a', {}, controller.signal, undefined, { sessionManager }), { name: 'AbortError' });
  assert.deepEqual(log, []);
});

// History and Agents can each contribute first. Only one tool, hence one emitter, may exist.
for (const order of [['current', 'agent'], ['agent', 'current']]) {
  test(`shared registration (${order.join(' then ')}) reports the source and stays silent on failure`, async () => {
    const events = createEventBus(), tools = [], log = [];
    const sm = SessionManager.inMemory(), other = SessionManager.inMemory();
    const pi = { events, on() {}, registerTool: tool => tools.push(tool) };
    const sources = {
      current: { current: async () => ({ path: '/private/current', count: 3 }) },
      agent: { shared: true, agent: async (id, _ctx, signal) => {
        signal?.throwIfAborted();
        if (id === 'gone') throw Error('Subagent history unavailable.');
        return { path: '/private/agent', count: 0 };
      } },
    };
    events.on(EXPORTED, e => { log.push(e); });
    for (const name of order) registerHistory(pi, { sessionManager: sm }, sources[name]);
    registerHistory(pi, { sessionManager: other }, { current: async () => ({ path: '/private/other', count: 9 }) });
    const [, shared, separate] = tools;
    assert.equal(tools.length, 3, 'first registration, joined update, unrelated session');
    await shared.execute('a', {}, undefined, undefined, { sessionManager: sm });
    await shared.execute('b', { id: 'secret-agent' }, undefined, undefined, { sessionManager: sm });
    await assert.rejects(shared.execute('c', { id: 'gone' }, undefined, undefined, { sessionManager: sm }));
    await assert.rejects(shared.execute('d', { id: 'x' }, AbortSignal.abort(), undefined, { sessionManager: sm }));
    await separate.execute('e', {}, undefined, undefined, { sessionManager: other });
    const sessionId = sm.getSessionId();
    assert.deepEqual(log, [
      { sessionId, source: 'current', count: 3 },
      { sessionId, source: 'agent', count: 0 },
      { sessionId: other.getSessionId(), source: 'current', count: 9 },
    ]);
  });
}
