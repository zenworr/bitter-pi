import assert from 'node:assert/strict';
import { test as nodeTest } from 'node:test';
import { fauxToolCall } from '@earendil-works/pi-ai';
import { batch, compact, compactFixture, task } from './fixtures/compact.mjs';

// A compaction awaited from inside tool execution would wait for its own run to finish.
const test = (name, fn) => nodeTest(`session_compact: ${name}`, { timeout: 10000 }, fn);
const starts = f => f.events.filter(e => e.type === 'compaction_start').map(e => e.reason);
const text = message => message.content.map(b => b.text).join('');
const threshold = () => ({ ...batch(compact()), tokens: 9200 });

function assertContinuation(f, { reason = 'manual', short = false } = {}) {
  assert.deepEqual(starts(f), [reason]);
  assert.deepEqual(f.results.map(r => [r.toolName, r.isError]), [['session_compact', false]]);
  assert.equal(f.chats.length, 2);
  assert.deepEqual(f.events.filter(e => e.type !== 'agent_settled').map(e => e.type), [
    'agent_start', 'agent_end', 'compaction_start', 'compaction_end', 'agent_start', 'agent_end',
  ]);
  assert.deepEqual(f.events.filter(e => e.type === 'agent_settled').map(e => e.aborted), [false, false]);
  assert.equal(f.continuations.length, 1);
  assert.equal(f.entries.some(e => e.type === 'custom'), false, 'no persisted control markers');
  // Pi projects a custom message as user content on the wire, but it must not
  // create a user input/billing boundary in the actual session.
  const users = f.messages.filter(m => m.role === 'user');
  assert.deepEqual(users.map(m => typeof m.content === 'string' ? m.content : text(m)),
    short ? [task] : ['Archived task Z71', task]);
  assert.equal(f.messages.at(-1).role, 'assistant');
  assert.equal(text(f.messages.at(-1)), 'Finished.');
  return text(f.chats[1].at(-1));
}

function assertNoRequest(f) {
  assert.deepEqual(starts(f), []);
  assert.equal(f.summaries.length + f.native.length + f.cuts.length + f.continuations.length, 0);
}

test('ordinary prompt declares standalone compaction and continuation without triggering extra work', async t => {
  const f = await compactFixture(t, { replies: [] });
  await f.run();
  assertNoRequest(f);
  assert.equal(f.chats.length, 1);
  const declaration = f.messages.flatMap(m => m.toolsAdded ?? []).find(tool => tool.name === 'session_compact');
  assert.match(declaration.description, /alone|standalone|by itself/i);
  assert.match(declaration.description, /last|final/i);
  assert.match(declaration.description, /follow-up|continue|resume/i);
  assert.deepEqual(Object.keys(declaration.parameters.properties), ['instructions']);
  assert.equal(declaration.parameters.properties.instructions.type, 'string');
  assert.deepEqual(declaration.parameters.required ?? [], []);
  const help = `${declaration.description} ${declaration.parameters.properties.instructions.description}`;
  assert.doesNotMatch(help, /quota|cost|charge/i);
  assert.match(help, /checkpoints/i);
  assert.match(help, /text/i);
});

test('a user /bitter-session-continue during the active continuation cannot release the original prompt', async t => {
  let commandReturned = false;
  const f = await compactFixture(t, {
    replies: [batch(compact()), {
      content: 'Finished.', delayed: true,
      async onRequest() {
        // The continuation request is in flight. Submit the command through Pi
        // before the transport releases the final answer on the next tick.
        await f.session.prompt('/bitter-session-continue');
        commandReturned = true;
      },
    }],
  });
  await f.session.prompt(task);
  assert.equal(f.session.getLastAssistantText(), 'Finished.', 'user command released the waiting prompt early');
  assert(commandReturned);
  assert(f.session.isIdle);
  assertContinuation(f);
});

for (const checkpoints of [false, true]) {
  const mode = checkpoints ? 'Checkpoints' : 'Pi';
  test(`${mode}: standalone call ends its run, compacts once and resumes on the new context`, async t => {
    const f = await compactFixture(t, { checkpoints });
    await f.run();
    assert.match(assertContinuation(f), /compact/i);
    assert.deepEqual(f.instructions, [undefined]);
    assert.equal(f.cuts.length, 1);
    assert.equal(f.cuts[0].fromHook, checkpoints);
    assert.equal(f.continuations[0].parentId, f.cuts[0].id);
    assert.equal(f.summaries.length, checkpoints ? 0 : 1);
    assert.equal(f.native.length, checkpoints ? 1 : 0);
    // Native checkpoints can retain recent user inputs, but not the old answer.
    assert.match(JSON.stringify(f.chats[0]), /Previous answer/);
    assert.doesNotMatch(JSON.stringify(f.chats[1]), /Previous answer/);
    assert.match(JSON.stringify(f.chats[1]), checkpoints ? /sealed-fixture/ : /Synthetic summary 1/);
  });

  test(`${mode}: SDK prompt itself awaits the delayed final answer without command bindings`, async t => {
    const f = await compactFixture(t, {
      checkpoints, replies: [batch(compact()), { content: 'Finished.', delayed: true }],
    });
    // This is the only promise awaited by a foreground delegated Agent. Inspect
    // the transcript immediately, before any host could drain detached work.
    await f.session.prompt(task);
    assert.equal(f.cuts.length, 1);
    assert.equal(f.session.getLastAssistantText(), 'Finished.', 'prompt returned before the final answer');
    assert(f.session.isIdle);
    assertContinuation(f);
  });

  test(`${mode}: custom instructions reach Pi's text summary, not a native checkpoint`, async t => {
    const instructions = 'Retain the migration number X203';
    const f = await compactFixture(t, { checkpoints, replies: [batch(compact({ instructions }))] });
    await f.run();
    assertContinuation(f);
    assert.deepEqual(f.instructions, [instructions]);
    assert.equal(f.native.length, 0);
    assert.equal(f.summaries.length, 1);
    assert.match(f.summaries[0], /Archived task Z71[\s\S]*Retain the migration number X203/);
    assert.equal(f.cuts.length, 1);
    assert.equal(f.cuts[0].usage.totalTokens, 100);
  });

  test(`${mode}: threshold defers to explicit instructions without a second summary`, async t => {
    const instructions = 'Preserve the exact marker Z71';
    const f = await compactFixture(t, { checkpoints, replies: [{ ...batch(compact({ instructions })), tokens: 9200 }] });
    await f.run();
    assert.deepEqual(starts(f), ['threshold', 'manual']);
    assert.deepEqual(f.instructions, [undefined, instructions]);
    assert.equal(f.native.length, 0);
    assert.equal(f.summaries.length, 1);
    assert(f.summaries[0].includes(instructions));
    assert.equal(f.cuts.length, 1);
    assert.equal(f.continuations.length, 1);
    assert.equal(f.chats.length, 2);
    assert.equal(text(f.chats[1].at(-1)), 'Context compacted.');
  });

  test(`${mode}: failed summarization continues once without a second attempt`, async t => {
    const f = await compactFixture(t, {
      checkpoints, fail: true, replies: [batch(compact({ instructions: 'Retain open tasks' }))],
    });
    await f.run();
    assert.match(assertContinuation(f), /fail|error/i);
    const end = f.events.find(e => e.type === 'compaction_end');
    assert.equal(end.aborted, false);
    assert.match(end.errorMessage, /fixture summary error/);
    assert.equal(f.summaries.length, 1);
    assert.equal(f.native.length + f.cuts.length, 0);
    assert.match(JSON.stringify(f.chats[1]), /Archived task Z71/);
  });

  test(`${mode}: cancelling the live summary suppresses the continuation, not a later request`, async t => {
    let cancel = true;
    const f = await compactFixture(t, { checkpoints, onSummary(signal) {
      if (cancel) {
        f.session.abortCompaction();
        assert(signal.aborted);
      }
    } });
    await f.run();
    assert.equal(f.chats.length, 1);
    assert.deepEqual(starts(f), ['manual']);
    assert.equal(f.events.find(e => e.type === 'compaction_end').aborted, true);
    assert.equal(f.cuts.length + f.continuations.length, 0);
    cancel = false;
    f.replies.push(batch(compact()));
    await f.run();
    assert.equal(f.chats.length, 3);
    assert.deepEqual(starts(f), ['manual', 'manual']);
    assert.equal(f.cuts.length, 1);
    assert.equal(f.continuations.length, 1);
  });

  test(`${mode}: threshold compaction before settlement satisfies the request`, async t => {
    const f = await compactFixture(t, { checkpoints, replies: [threshold()] });
    await f.run();
    assertContinuation(f, { reason: 'threshold' });
    assert.equal(f.cuts.length, 1);
    assert.equal(f.summaries.length + f.native.length, 1);
  });

  test(`${mode}: repeated requests, disk resume and sibling branch charge once apiece`, async t => {
    const f = await compactFixture(t, { checkpoints, replies: [] });
    const path = f.session.sessionFile;
    const parent = f.entries.find(e => e.message?.role === 'assistant').id;
    for (let n = 1; n <= 4; n++) {
      if (n === 3) assert.equal((await f.runtime.switchSession(path)).cancelled, false);
      if (n === 4) assert.equal((await f.session.navigateTree(parent)).cancelled, false);
      f.replies.push(batch(compact()));
      await f.run();
      assert.equal(f.chats.length, n * 2);
      assert.equal(f.continuations.length, n);
      assert.equal(f.summaries.length + f.native.length, n);
      assert.equal(f.cuts.length, n);
      assert.equal(f.session.sessionManager.getBranch().filter(e => e.type === 'compaction').length, n === 4 ? 1 : n);
      const charges = f.entries.filter(e => (e.type === 'compaction' && e.usage) || e.type === 'usage');
      assert.deepEqual(charges.map(e => e.usage.totalTokens), Array(n).fill(100));
      assert.equal(f.entries.some(e => e.type === 'custom'), false);
    }
    await f.run('Ordinary follow-up');
    assert.equal(f.chats.length, 9);
    assert.equal(starts(f).length, 4);
    assert.equal(f.continuations.length, 4);
  });
}

test('short history fails before provider dispatch and still resumes', async t => {
  const f = await compactFixture(t, { short: true });
  await f.run();
  assert.match(assertContinuation(f, { short: true }), /fail|nothing|small/i);
  assert.match(f.events.find(e => e.type === 'compaction_end').errorMessage, /nothing to compact/i);
  assert.equal(f.summaries.length + f.native.length + f.cuts.length, 0);
});

test('prompt awaits a delayed answer across consecutive requests with different outcomes', async t => {
  const f = await compactFixture(t, {
    replies: [batch(compact()), batch(compact()), { content: 'Finished both requests.', delayed: true }],
  });
  await f.session.prompt(task);
  assert.equal(f.session.getLastAssistantText(), 'Finished both requests.');
  assert(f.session.isIdle);
  assert.deepEqual(starts(f), ['manual', 'manual']);
  assert.equal(f.chats.length, 3);
  assert.equal(f.summaries.length, 1);
  assert.equal(f.cuts.length, 1);
  assert.equal(f.continuations.length, 2);
  assert.match(text(f.chats[2].at(-1)), /fail|nothing|small/i);
});

for (const order of ['first', 'last', 'twice']) {
  test(`reject the entire compact request in mixed or conflicting batches (${order})`, async t => {
    const info = fauxToolCall('session_info', {});
    const calls = order === 'twice' ? [compact(), compact()] : order === 'first' ? [compact(), info] : [info, compact()];
    const f = await compactFixture(t, { replies: [batch(...calls)] });
    await f.run();
    assertNoRequest(f);
    assert.deepEqual(f.results.map(r => [r.toolCallId, r.isError]), calls.map(c => [c.id, c.name === 'session_compact']));
    assert.equal(f.chats.length, 2, 'ordinary tool-result turn should still run');
    assert.equal(f.events.filter(e => e.type === 'agent_start').length, 1);
  });
}

test('Code Mode only keeps compact directly visible, but a real script cannot invoke it', async t => {
  const code = `const info = await tools.session_info({});
    if (!info.model) throw Error('session_info unavailable');
    try { await tools.session_compact({}); return 'unexpected success'; }
    catch (e) { return 'blocked: ' + e.message; }`;
  const f = await compactFixture(t, { code: 'only', replies: [batch(fauxToolCall('codemode', { code }))] });
  await f.run();
  assert(f.tools[0].includes('session_compact'));
  assert(!f.tools[0].includes('session_info'));
  assert(!f.session.getCallableToolNames().includes('session_compact'));
  assert.equal(f.results.length, 1);
  assert.match(text(f.results[0]), /blocked: /);
  assert.equal(f.results[0].isError, false);
  assertNoRequest(f);
});

test('abort the tool run before settlement', async t => {
  const f = await compactFixture(t);
  let aborted;
  f.session.subscribe(e => { if (e.type === 'agent_end') aborted = f.session.abort(); });
  await f.run();
  await aborted;
  assert(f.events.find(e => e.type === 'agent_settled').aborted);
  assert.equal(f.results[0].isError, false);
  assert.equal(f.chats.length, 1);
  assertNoRequest(f);
});

test('Session first: cancelling the deferred text cut does not resume or suppress the next native cut', async t => {
  const f = await compactFixture(t, {
    checkpoints: true, sessionFirst: true,
    replies: [{ ...batch(compact({ instructions: 'Keep X203' })), tokens: 9200 }],
    onSummary() { if (f.chats.length === 1 && !f.native.length) f.session.abortCompaction(); },
  });
  await f.run();
  assert.deepEqual(starts(f), ['threshold', 'manual']);
  assert.equal(f.summaries.length, 1);
  assert.equal(f.native.length + f.cuts.length + f.continuations.length, 0);
  f.replies.push({ content: 'Done' });
  await f.run();
  assert.equal(f.native.length, 1);
  assert.equal(f.cuts.length, 1);
  assert.equal(f.chats.length, 2);
});

test('failed threshold compaction resumes once without adding a manual retry', async t => {
  const f = await compactFixture(t, { fail: true, replies: [threshold()] });
  await f.run();
  // Pi 1.10 checks the still-high usage again *before* starting a new turn.
  // Permit that SDK-owned attempt, but never a second extension request.
  assert([1, 2].includes(starts(f).length));
  assert(starts(f).every(reason => reason === 'threshold'));
  assert.equal(f.summaries.length, starts(f).length);
  assert.equal(f.cuts.length, 0);
  assert.equal(f.continuations.length, 1);
  assert.equal(f.chats.length, 2);
  assert.match(text(f.chats[1].at(-1)), /fail|error/i);
});

for (const instructions of [undefined, 'Preserve the marker']) {
  test('abort an intervening auto-compaction without a manual fallback' + (instructions ? ' (custom)' : ''), async t => {
    const f = await compactFixture(t, { replies: [{ ...batch(compact({ instructions })), tokens: 9200 }] });
    f.session.subscribe(e => { if (e.type === 'compaction_start') f.session.abortCompaction(); });
    await f.run();
    assert.deepEqual(starts(f), ['threshold']);
    assert.equal(f.events.find(e => e.type === 'compaction_end').aborted, true);
    assert.equal(f.chats.length, 1);
    assert.equal(f.cuts.length + f.continuations.length, 0);
  });
}

for (const checkpoints of [false, true]) {
  test(`steering supersedes instructions but keeps the threshold cut (Checkpoints: ${checkpoints})`, async t => {
    const f = await compactFixture(t, {
      checkpoints, replies: [{ ...batch(compact({ instructions: 'Superseded' })), tokens: 9200 }],
    });
    let sent;
    f.session.subscribe(e => { if (e.type === 'tool_execution_end') sent = f.session.steer('Revised task'); });
    await f.run();
    await sent;
    assert.deepEqual(starts(f), ['threshold']);
    assert.equal(f.cuts.length, 1);
    assert.equal(f.native.length, Number(checkpoints));
    assert.equal(f.continuations.length, 0);
    assert.equal(f.chats.length, 2);
    assert.equal(text(f.chats[1].at(-1)), 'Revised task');
  });
}

for (const at of ['tool_execution_start', 'tool_execution_end']) {
  test(`user steering at ${at} supersedes compaction`, async t => {
    const f = await compactFixture(t);
    let sent;
    f.session.subscribe(e => { if (e.type === at) sent = f.session.steer('Revised task'); });
    await f.run();
    await sent;
    assert.equal(f.chats.length, 2);
    assert.equal(text(f.chats[1].at(-1)), 'Revised task');
    assert.equal(f.results[0].isError, at === 'tool_execution_start');
    assertNoRequest(f);
  });
}

test('replacement aborts a live summary, shuts down the old session and drops pending work', async t => {
  let replacement;
  const f = await compactFixture(t, { onSummary(signal) {
    replacement = f.runtime.newSession();
    return new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
  } });
  const old = f.session.sessionManager;
  await f.run();
  assert.equal((await replacement).cancelled, false);
  assert.notEqual(f.session.sessionManager, old);
  assert.equal(f.events.find(e => e.type === 'session_shutdown').reason, 'new');
  assert.equal(f.events.find(e => e.type === 'compaction_end').aborted, true);
  assert.equal(old.getEntries().some(e => ['custom', 'custom_message', 'compaction'].includes(e.type)), false);
  await f.run('First task in new session');
  assert.equal(f.chats.length, 2);
  assert.equal(f.continuations.length, 0);
});

// Pi explicitly exposes idle state at manual compaction_end so hosts can deliver
// queued input. These exercise the gap between that event and ctx.compact's callback.
for (const action of ['navigate', 'replace', 'prompt']) {
  test(`compaction_end: ${action} before continuation dispatch must supersede stale work`, async t => {
    const f = await compactFixture(t);
    const parent = f.entries.find(e => e.message?.role === 'assistant').id;
    let pending;
    f.session.subscribe(e => {
      if (e.type !== 'compaction_end') return;
      if (action === 'navigate') pending = f.session.navigateTree(parent);
      if (action === 'replace') pending = f.runtime.newSession();
      if (action === 'prompt') pending = f.session.prompt('Changed my mind');
    });
    await f.run();
    assert(pending);
    const outcome = await pending;
    if (action === 'navigate') assert.equal(f.session.sessionManager.getLeafId(), parent);
    if (action === 'replace') assert.equal(f.events.find(e => e.type === 'session_shutdown').reason, 'new');
    if (action === 'prompt') assert.equal(text(f.chats[1].at(-1)), 'Changed my mind');
    else assert.equal(outcome.cancelled, false);
    assert.equal(f.chats.length, action === 'prompt' ? 2 : 1, 'stale model request after compaction');
    assert.equal(f.continuations.length, 0);
  });
}
