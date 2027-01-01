// A notifier that must report each finished run once, never at the pause before compact() resumes.
import assert from 'node:assert/strict';
import { test as nodeTest } from 'node:test';
import { fauxToolCall } from '@earendil-works/pi-ai';
import { batch, compact, compactFixture, task } from './fixtures/compact.mjs';

const test = (name, fn) => nodeTest(`continuation events: ${name}`, { timeout: 10000 }, fn);
const STATUS = 'bitter-pi:session:status', END = 'bitter-pi:session:continuation';

function consumer(log) {
  return pi => {
    let sessionId, settled = false, closed = false;
    function continuing() {
      const replies = [];
      pi.events.emit(STATUS, { sessionId, respond: s => replies.push(s) });
      assert.equal(replies.length, 1, 'exactly one synchronous reply');
      assert.deepEqual(Object.keys(replies[0]).sort(), ['continuing', 'sessionId']);
      assert.equal(replies[0].sessionId, sessionId);
      return replies[0].continuing;
    }
    function check() {
      if (closed || !settled || continuing()) return;
      settled = false;
      log.push('done');
    }
    pi.on('session_start', (_, ctx) => { sessionId = ctx.sessionManager.getSessionId(); });
    pi.on('session_shutdown', () => { closed = true; });
    pi.on('agent_start', () => { settled = false; });
    pi.on('agent_settled', () => { settled = true; log.push('settled'); check(); });
    pi.events.on(END, event => {
      assert.deepEqual(Object.keys(event).sort(), ['outcome', 'sessionId']);
      assert.equal(event.sessionId, sessionId);
      assert.equal(continuing(), false, 'status already reflects the end');
      log.push(event.outcome);
      check();
    });
  };
}
// Extension load order decides which agent_settled handler runs first.
async function fixture(t, options = {}) {
  const early = [], late = [], workflows = [], order = [];
  function track(pi) {
    for (const phase of ['start', 'end']) pi.events.on(`bitter-pi:workflow:${phase}`, data => {
      const replies = [];
      pi.events.emit(STATUS, { sessionId: data.sessionId, respond: s => replies.push(s.continuing) });
      assert.deepEqual(replies, [phase === 'start'], 'status must reflect the workflow event immediately');
      workflows.push({ phase, data });
      order.push(phase);
    });
    for (const hook of ['agent_start', 'agent_end', 'agent_settled']) pi.on(hook, () => { order.push(hook); });
  }
  let bus;
  const f = await compactFixture(t, {
    ...options, before: [track, consumer(early)], after: [consumer(late), pi => { bus = pi.events; }],
  });
  return Object.assign(f, {
    early, late, order, workflows,
    checkWorkflows(count) {
      const sessionId = f.session.sessionManager.getSessionId();
      const ids = workflows.filter(e => e.phase === 'start').map(e => e.data.id);
      assert.equal(ids.length, count);
      assert.equal(new Set(ids).size, count);
      for (const id of ids) assert.ok(typeof id === 'string' && id.length > 0);
      assert.deepEqual(workflows, ids.flatMap(id => ['start', 'end'].map(phase => ({ phase, data: { sessionId, id } }))));
    },
    send: request => bus.emit(STATUS, request),
    query(sessionId = f.session.sessionManager.getSessionId()) {
      const replies = [];
      bus.emit(STATUS, { sessionId, respond: s => replies.push(s) });
      return replies.map(s => s.continuing);
    },
    clear() { early.length = late.length = 0; },
    outcomes: () => [early, late].map(log => log.filter(x => x !== 'settled')),
  });
}
const both = (...log) => [log, log];

test('ordinary runs and rejected calls emit nothing', async t => {
  const f = await fixture(t, { replies: [] });
  await f.run();
  assert.deepEqual(f.outcomes(), both('done'));
  f.clear();
  f.replies.push(batch(compact(), fauxToolCall('session', {})), batch(compact({ extra: true })));
  await f.run();
  assert(f.results.filter(r => r.toolName === 'compact').every(r => r.isError));
  assert.deepEqual(f.outcomes(), both('done'));
  await f.session.compact();
  assert.deepEqual(f.outcomes(), both('done'), 'a manual /compact is not a continuation');
  f.checkWorkflows(0);
});

for (const checkpoints of [false, true]) {
  test(`success is announced after the pause and before the final answer (Checkpoints: ${checkpoints})`, async t => {
    const seen = [];
    const f = await fixture(t, { checkpoints, onSummary: () => { seen.push(f.query()); } });
    await f.run();
    for (const log of [f.early, f.late]) assert.deepEqual(log, ['settled', 'success', 'settled', 'done']);
    assert.deepEqual(seen, [[true]], 'still continuing while compaction runs');
    f.checkWorkflows(1);
    assert.deepEqual(f.order, ['agent_start', 'start', 'agent_end', 'agent_settled',
      'agent_start', 'end', 'agent_end', 'agent_settled']);
    assert.deepEqual(f.query(), [false]);
  });
}

test('failed compaction still continues, without exposing the error', async t => {
  const f = await fixture(t, { fail: true });
  await f.run();
  assert.deepEqual(f.outcomes(), both('error', 'done'));
  f.checkWorkflows(1);
});

test('consecutive requests each end once', async t => {
  const f = await fixture(t, { replies: [batch(compact()), batch(compact())] });
  await f.run();
  assert.deepEqual(f.outcomes(), both('success', 'error', 'done'));
  f.checkWorkflows(2);
});

test('cancelling the summary finishes the run although no later agent_settled arrives', async t => {
  const f = await fixture(t, { onSummary: () => f.session.abortCompaction() });
  await f.run();
  for (const log of [f.early, f.late]) assert.equal(log.filter(x => x === 'settled').length, 1);
  assert.deepEqual(f.outcomes(), both('cancelled', 'done'));
  f.checkWorkflows(1);
});

test('aborting before settlement is cancelled', async t => {
  const f = await fixture(t);
  let aborted;
  f.session.subscribe(e => { if (e.type === 'agent_end') aborted = f.session.abort(); });
  await f.run();
  await aborted;
  assert.deepEqual(f.outcomes(), both('cancelled', 'done'));
  f.checkWorkflows(1);
});

test('steering supersedes the request as cancelled, and the steered run finishes once', async t => {
  const f = await fixture(t);
  let sent;
  f.session.subscribe(e => { if (e.type === 'tool_execution_end') sent = f.session.steer('Revised task'); });
  await f.run();
  await sent;
  assert.equal(f.continuations.length, 0);
  assert.deepEqual(f.outcomes(), both('cancelled', 'done'));
  f.checkWorkflows(1);
});

for (const action of ['navigate', 'prompt']) {
  test(`${action} during the dispatch gap is cancelled`, async t => {
    const f = await fixture(t);
    const parent = f.entries.find(e => e.message?.role === 'assistant').id;
    let pending;
    f.session.subscribe(e => {
      if (e.type !== 'compaction_end') return;
      pending = action === 'navigate' ? f.session.navigateTree(parent) : f.session.prompt('Changed my mind');
    });
    await f.run();
    await pending;
    f.checkWorkflows(1);
    assert.deepEqual(f.query(), [false]);
    for (const log of f.outcomes()) {
      assert.equal(log.filter(x => x === 'cancelled').length, 1);
      assert.equal(log.includes('success'), false);
      assert.equal(log.at(-1), 'done');
    }
  });
}

test('a provider error worded like success is still an error', async t => {
  const f = await fixture(t, { fail: 'Context compacted.', replies: [{ ...batch(compact()), tokens: 9200 }] });
  await f.run();
  assert(f.events.filter(e => e.type === 'compaction_start').every(e => e.reason === 'threshold'));
  assert.deepEqual(f.outcomes(), both('error', 'done'));
  f.checkWorkflows(1);
});

test('switching away and back keeps exactly one responder', async t => {
  const f = await fixture(t);
  await f.run();
  const path = f.session.sessionFile, id = f.session.sessionManager.getSessionId();
  await f.runtime.newSession();
  assert.deepEqual(f.query(id), []);
  await f.runtime.switchSession(path);
  assert.deepEqual(f.query(id), [false]);
  f.clear();
  f.replies.push(batch(compact()));
  await f.run();
  assert.deepEqual(f.outcomes(), both('success', 'done'));
  f.checkWorkflows(2);
});

test('replacing the session mid-summary emits nothing afterwards and rebinds to the new ID', async t => {
  let replacement;
  const f = await fixture(t, { onSummary(signal) {
    replacement = f.runtime.newSession();
    return new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
  } });
  const old = f.session.sessionManager.getSessionId();
  await f.run();
  await replacement;
  assert.deepEqual(f.outcomes(), both(), 'no continuation on shutdown');
  assert.deepEqual(f.workflows.map(e => [e.phase, e.data.sessionId]), [['start', old]], 'shutdown drops the workflow silently');
  assert.deepEqual(f.query(old), []);
  assert.deepEqual(f.query(), [false]);
  f.clear();
  await f.run('First task in new session');
  assert.deepEqual(f.outcomes(), both('done'));
});

test('reload leaves one responder; foreign and malformed queries get no answer', async t => {
  const f = await fixture(t, { replies: [] });
  await f.session.reload();
  assert.deepEqual(f.query(), [false]);
  assert.deepEqual(f.query('other'), []);
  const sessionId = f.session.sessionManager.getSessionId();
  for (const bad of [undefined, null, 'text', {}, { sessionId }, { sessionId, respond: true }, { respond: assert.fail }])
    f.send(bad);
  f.replies.push(batch(compact()));
  await f.run(task);
  assert.deepEqual(f.outcomes(), both('success', 'done'), 'no duplicates from the old instance');
  f.checkWorkflows(1);
});
