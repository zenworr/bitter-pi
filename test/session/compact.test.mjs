import assert from 'node:assert/strict';
import { test as nodeTest } from 'node:test';
import { fauxToolCall } from '@earendil-works/pi-ai';
import { Type } from 'typebox';
import checkpointsExtension from '../../extensions/checkpoints.ts';
import { batch, compact, compactFixture, task } from './fixtures/compact.mjs';

// A compaction awaited from inside tool execution would wait for its own run to finish.
const test = (name, fn) => nodeTest(`compact: ${name}`, { timeout: 10000 }, fn);
const starts = f => f.events.filter(e => e.type === 'compaction_start').map(e => e.reason);
const text = message => message.content.map(b => b.text).join('');
const userInputs = f => f.messages.filter(m => m.role === 'user')
  .map(m => typeof m.content === 'string' ? m.content : text(m));
const threshold = () => ({ ...batch(compact()), tokens: 9200 });

const observe = outcomes => pi => {
  pi.events.on('bitter-pi:session:continuation', e => outcomes.push(e.outcome));
};
const longError = 'summary failure: ' + 'detail '.repeat(180) + 'END_REASON';
// Checkpoints records native usage separately. Pi only persists text summary
// usage on a committed cut, not on a failed text response.
const charges = f => f.entries.filter(e => (e.type === 'compaction' && e.usage) || e.type === 'usage')
  .map(e => [e.usage.totalTokens, e.usage.cost.total]);

function assertContinuation(f, { reason = 'manual', short = false, priorTool } = {}) {
  assert.deepEqual(starts(f), [reason]);
  const calls = priorTool ? [priorTool, 'compact'] : ['compact'];
  assert.deepEqual(f.results.map(r => [r.toolName, r.isError]), calls.map(name => [name, false]));
  assert.equal(f.chats.length, calls.length + 1);
  assert.deepEqual(f.events.filter(e => e.type !== 'agent_settled').map(e => e.type), [
    'agent_start', 'agent_end', 'compaction_start', 'compaction_end', 'agent_start', 'agent_end',
  ]);
  assert.deepEqual(f.events.filter(e => e.type === 'agent_settled').map(e => e.aborted), [false, false]);
  assert.equal(f.continuations.length, 1);
  assert.equal(f.entries.some(e => e.type === 'custom'), false, 'no persisted control markers');
  // Pi projects a custom message as user content on the wire, but it must not
  // create a user input/billing boundary in the actual session.
  assert.deepEqual(userInputs(f), short ? [task] : ['Archived task Z71', task]);
  assert.equal(f.messages.at(-1).role, 'assistant');
  assert.equal(text(f.messages.at(-1)), 'Finished.');
  return text(f.chats.at(-1).at(-1));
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
  const declaration = f.messages.flatMap(m => m.toolsAdded ?? []).find(tool => tool.name === 'compact');
  assert.match(declaration.description, /only tool in your reply/i);
  assert.match(declaration.description, /at the end of this run/i);
  assert.match(declaration.description, /queued input.*before compaction/i);
  assert.match(declaration.description, /directly/i);
  assert.match(declaration.description, /cancellation.*new input.*navigation.*prevent/i);
  assert.match(declaration.description, /resumes once.*even on failure/i);
  assert.deepEqual(declaration.parameters.properties, {});
  assert.equal(declaration.parameters.additionalProperties, false);
  assert.doesNotMatch(declaration.description, /instructions|quota|cost|charge/i);
});

for (const args of [{ instructions: 'Retain X203' }, { extra: true }]) {
  test(`rejects ${Object.keys(args)[0]} without ending the run`, async t => {
    const f = await compactFixture(t, { checkpoints: true, replies: [batch(compact(args))] });
    await f.run();
    assertNoRequest(f);
    assert.equal(f.results[0].isError, true);
    assert.match(text(f.results[0]), /unknown field/);
    assert.equal(f.events.filter(e => e.type === 'agent_start').length, 1);
    assert.equal(f.chats.length, 2);
  });
}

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

  test(`${mode}: manual /compact instructions reach Pi's text summary`, async t => {
    const f = await compactFixture(t, { checkpoints, replies: [] });
    await f.run();
    await f.session.compact('Retain the migration number X203');
    assert.equal(f.continuations.length, 0);
    assert.equal(f.native.length, 0);
    assert.equal(f.summaries.length, 1);
    assert.match(f.summaries[0], /Archived task Z71[\s\S]*Retain the migration number X203/);
    assert.equal(f.cuts.length, 1);
    assert.equal(f.cuts[0].usage.totalTokens, 100);
  });

  test(`${mode}: failed summarization continues once without a second attempt`, async t => {
    const outcomes = [];
    const f = await compactFixture(t, { checkpoints, fail: longError, after: [observe(outcomes)] });
    await f.run();
    assert.deepEqual(outcomes, ['error']);
    const content = assertContinuation(f);
    assert(content.includes(longError));
    assert.equal(f.continuations[0].content, content);
    assert.deepEqual(charges(f), checkpoints ? [[31, 0.25]] : []);
    const end = f.events.find(e => e.type === 'compaction_end');
    assert.equal(end.aborted, false);
    assert.equal(content, end.errorMessage);
    assert.equal(f.summaries.length, 1);
    assert.equal(f.native.length, Number(checkpoints));
    assert.equal(f.cuts.length, 0);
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
      assert.deepEqual(charges(f), Array(n).fill([100, 0.125]));
      assert.equal(f.entries.some(e => e.type === 'custom'), false);
    }
    await f.run('Ordinary follow-up');
    assert.equal(f.chats.length, 9);
    assert.equal(starts(f).length, 4);
    assert.equal(f.continuations.length, 4);
  });
}

for (const [reason, nativeError] of [['manual', '529 Overloaded'], ['threshold', 'Request timed out']]) {
  test(`Checkpoints: ${reason} paid fallback resumes once without repeating the task or tool`, async t => {
    let effects = 0;
    const outcomes = [];
    const effect = pi => pi.registerTool({
      name: 'effect', label: 'Effect', description: 'Record an effect.', parameters: Type.Object({}),
      async execute() {
        effects++;
        return { content: [{ type: 'text', text: 'Recorded.' }], details: {} };
      },
    });
    const f = await compactFixture(t, {
      checkpoints: true, nativeError, after: [effect, observe(outcomes)],
      replies: [batch(fauxToolCall('effect', {})), reason === 'manual' ? batch(compact()) : threshold()],
    });
    await f.run();
    assert.equal(assertContinuation(f, { reason, priorTool: 'effect' }), 'Context compacted.');
    assert.equal(f.native.length, 1);
    assert.equal(f.summaries.length, 1);
    assert.deepEqual(charges(f), [[31, 0.25], [100, 0.125]]);
    assert.equal(f.cuts.length, 1);
    assert.equal(f.cuts[0].fromHook, false);
    assert.deepEqual(outcomes, ['success']);
    assert.equal(f.continuations[0].parentId, f.cuts[0].id);
    assert.match(JSON.stringify(f.chats.at(-1)), /Synthetic summary 1/);
    assert.equal(effects, 1);
  });
}

test('Checkpoints: failed paid fallback reports the text error once without retrying either request', async t => {
  const f = await compactFixture(t, { checkpoints: true, nativeError: '529 Overloaded', fail: 'Failed text summary' });
  await f.run();
  assert.match(assertContinuation(f), /Failed text summary/);
  assert.equal(f.native.length, 1);
  assert.equal(f.summaries.length, 1);
  assert.equal(f.cuts.length, 0);
  assert.deepEqual(charges(f), [[31, 0.25]]);
});

// Seed an encrypted checkpoint through the SDK. The next cut fails natively,
// then the provider is overloaded when asked to turn that checkpoint into text.
async function unavailableHandoff(t, { sessionFirst = false, onHandoff, last = [] } = {}) {
  const outcomes = [];
  const options = {
    checkpoints: !sessionFirst, replies: [], onHandoff,
    after: [observe(outcomes), ...last, ...(sessionFirst ? [checkpointsExtension] : [])],
  };
  const f = await compactFixture(t, options);
  await f.run();
  await f.session.compact();
  options.nativeError = '503 Service Unavailable';
  return Object.assign(f, { outcomes, recover() { options.nativeError = undefined; } });
}

for (const reason of ['manual', 'threshold']) {
  for (const [steer, sessionFirst] of [[false, false], [true, false], [false, true], [true, true]]) {
    test(`Checkpoints: ${reason} unavailable handoff (steer: ${steer}, Session first: ${sessionFirst})`, async t => {
      const f = await unavailableHandoff(t, {
        sessionFirst,
        async onHandoff() {
          if (steer) assert.equal(await f.session.steer('Revision'), 'queued');
        },
      });
      f.replies.push(reason === 'threshold' ? threshold() : batch(compact()), { content: 'Finished.', delayed: true });
      await f.run('Next: ' + task);
      assert.equal(starts(f)[1], reason);
      const superseded = steer && reason === 'threshold';
      assert.deepEqual(f.outcomes, [superseded ? 'cancelled' : 'error']);
      assert.equal(f.chats.length, 3);
      assert.equal(f.results.length, 1);
      assert.equal(f.native.length, 2);
      assert.equal(f.handoffs.length, 1);
      assert.equal(f.summaries.length, 0);
      assert.deepEqual(charges(f), [[100, 0.125], [31, 0.25], [17, 0.02]]);
      assert.equal(f.cuts.length, 1);
      assert.equal(f.continuations.length, Number(!superseded));
      const failure = f.continuations[0]?.content;
      if (!superseded) {
        assert.match(failure, /Compaction failed.*context is unchanged/s);
        assert.match(failure, /529 Overloaded/);
        assert.doesNotMatch(failure, /Continue the task|without retrying/);
      }
      const resumed = f.chats.at(-1);
      assert.deepEqual(resumed.filter(x => x.type === 'compaction'), [
        { type: 'compaction', id: 'cmp_1', encrypted_content: 'sealed-fixture' },
      ]);
      assert.equal(JSON.stringify(resumed).match(/Automatic attempts resume/g)?.length, 1);
      assert.equal(text(resumed.at(-1)), steer ? 'Revision' : failure);
      assert.equal(f.session.pendingMessageCount, 0);
      assert.equal(f.session.getLastAssistantText(), 'Finished.');
    });
  }
}

for (const timing of ['tool_execution_end', 'handoff']) {
  for (const method of ['steer', 'followUp']) {
    test('Checkpoints: ' + method + ' at ' + timing + ' survives the unavailable handoff', async t => {
      let sent;
      function queue() { sent = f.session[method]('Revision'); }
      const f = await unavailableHandoff(t, { onHandoff: timing === 'handoff' ? queue : undefined });
      if (timing === 'tool_execution_end') f.session.subscribe(e => {
        if (e.type === timing) queue();
      });
      f.replies.push(threshold());
      await f.run('Next: ' + task);
      await sent;
      assert.equal(f.chats.length, timing === 'handoff' && method === 'followUp' ? 4 : 3);
      assert.equal(text(f.chats.at(-1).at(-1)), 'Revision');
      assert.equal(f.session.pendingMessageCount, 0);
      assert.equal(f.session.getLastAssistantText(), 'Finished.');
      assert.equal(f.handoffs.length, 1);
      assert.equal(f.native.length, 2);
    });
  }
}

test('Checkpoints: a branch change after the failed handoff cannot redirect steering', async t => {
  const f = await unavailableHandoff(t, { onHandoff: () => f.session.steer('Revision') });
  f.session.subscribe(e => {
    if (e.type === 'compaction_end') f.session.sessionManager.branch(f.cuts[0].id);
  });
  f.replies.push(threshold());
  await f.run('Next: ' + task);
  assert.equal(f.handoffs.length, 1);
  assert.equal(f.chats.length, 2);
  assert.deepEqual(f.outcomes, ['cancelled']);
});

test('Checkpoints: a new standalone request gets a fresh attempt during the outage', async t => {
  const f = await unavailableHandoff(t);
  f.replies.push(threshold(), threshold());
  await f.run('Next: ' + task);
  assert.deepEqual(f.outcomes, ['error', 'error']);
  assert.equal(f.chats.length, 4);
  assert.equal(f.native.length, 3);
  assert.equal(f.handoffs.length, 2);
  assert.equal(f.cuts.length, 1);
  assert.equal(f.summaries.length, 0);
  assert.equal(f.session.getLastAssistantText(), 'Finished.');
});

for (const sessionFirst of [false, true]) {
  test(`Checkpoints: threshold abort at compaction_end releases the next prompt (Session first: ${sessionFirst})`, async t => {
    const f = await unavailableHandoff(t, { sessionFirst });
    const off = f.session.subscribe(e => {
      if (e.type !== 'compaction_end') return;
      off();
      f.session.abortCompaction();
    });
    f.replies.push(threshold());
    await f.run('Next: ' + task);
    assert.deepEqual(f.outcomes, ['cancelled']);
    assert.equal(f.handoffs.length, 1);
    assert.equal(f.chats.length, 2);
    assert.equal(f.continuations.length + f.summaries.length, 0);
    // The failed request's threshold suppression must not outlive cancellation.
    f.recover();
    await f.run('Fresh unrelated prompt.');
    assert.equal(f.native.length, 3);
    assert.equal(f.cuts.length, 2);
    assert.equal(f.chats.length, 3);
    assert.equal(f.continuations.length, 0);
  });
}

// Rejected arguments keep the tool loop running, unlike an accepted request.
const fullLoop = () => ({ ...batch(compact({ extra: true })), tokens: 9200 });

for (const sessionFirst of [false, true]) {
  test(`Checkpoints: a cancelled failure does not suppress a later run's threshold (Session first: ${sessionFirst})`, async t => {
    const f = await unavailableHandoff(t, { sessionFirst });
    const off = f.session.subscribe(e => {
      if (e.type !== 'compaction_end') return;
      off();
      f.session.sessionManager.branch(f.cuts[0].id);
    });
    f.replies.push(batch(compact()));
    await f.run('Next: ' + task);
    assert.deepEqual(f.outcomes, ['cancelled']);
    f.recover();
    f.replies.push(fullLoop());
    await f.run('Fresh prompt. ' + task);
    assert.deepEqual(starts(f).slice(1), ['manual', 'threshold']);
    assert.equal(f.native.length, 3);
    assert.equal(f.cuts.length, 2);
  });

  test(`Checkpoints: a steered run does not pay for the failed cut again (Session first: ${sessionFirst})`, async t => {
    const f = await unavailableHandoff(t, { sessionFirst, onHandoff: () => f.session.steer('Revision') });
    f.replies.push(threshold(), fullLoop());
    await f.run('Next: ' + task);
    assert.deepEqual(f.outcomes, ['cancelled']);
    assert(starts(f).filter(reason => reason === 'threshold').length > 1);
    assert.equal(f.native.length, 2);
    assert.equal(f.handoffs.length, 1);
    assert.equal(f.chats.length, 4);
    assert.equal(f.session.getLastAssistantText(), 'Finished.');
  });
}

const lateChanges = {
  cancel: f => { void f.session.abort(); },
  abort: f => f.session.abortCompaction(),
  branch: f => f.session.sessionManager.branch(f.cuts[0].id),
  model: f => f.session.setModel({ ...f.session.model, id: 'other' }),
  input: f => f.session.sessionManager.appendMessage({ role: 'user', content: 'Unrelated', timestamp: Date.now() }),
};

// No standalone compact() request: Pi itself would continue after this veto.
const ordinaryTurn = () => ({ ...batch(fauxToolCall('session', {})), tokens: 9200 });
for (const stage of ['tool loop', 'pre-prompt']) {
  for (const change of ['branch', 'model', 'input']) {
    test(`Checkpoints: ${change} change after a postponed ${stage} cut stops ordinary work`, async t => {
      let failures = 0;
      const f = await unavailableHandoff(t, { last: [pi => pi.on('session_compact_failed', async () => {
        if (++failures === 1) await lateChanges[change](f);
      })] });
      if (stage === 'tool loop') f.replies.push(ordinaryTurn());
      else {
        const reply = f.messages.findLast(m => m.role === 'assistant');
        f.session.sessionManager.appendMessage({ role: 'user', content: task, timestamp: Date.now() });
        f.session.sessionManager.appendMessage({ ...reply, timestamp: Date.now() + 1,
          usage: { ...reply.usage, input: 9195, totalTokens: 9200 } });
        f.session.refreshContext();
      }
      await f.run('Next: ' + task);
      assert.equal(failures, 1);
      assert.equal(f.handoffs.length, 1);
      assert.equal(f.chats.length, stage === 'tool loop' ? 2 : 1);
      assert.equal(f.events.findLast(e => e.type === 'agent_settled').aborted, true);
      if (change === 'branch') {
        await f.run('Fresh task');
        assert.equal(text(f.chats.at(-1).at(-1)), 'Fresh task');
        assert.equal(f.session.getLastAssistantText(), 'Finished.');
      }
    });
  }
}

test('Checkpoints: ordinary tool loop delivers steering after a postponed cut', async t => {
  const f = await unavailableHandoff(t, { onHandoff: () => f.session.steer('Revision') });
  f.replies.push(ordinaryTurn());
  await f.run('Next: ' + task);
  assert.equal(f.handoffs.length, 1);
  assert.equal(f.chats.length, 3);
  assert.match(JSON.stringify(f.chats.at(-1)), /529 Overloaded.*Automatic attempts resume/);
  assert.equal(text(f.chats.at(-1).at(-1)), 'Revision');
  assert.equal(f.session.pendingMessageCount, 0);
  assert.equal(f.session.getLastAssistantText(), 'Finished.');
});

test('Checkpoints: Bash output and an extension note do not replace the pending turn', async t => {
  let api;
  const f = await unavailableHandoff(t, {
    last: [pi => { api = pi; }],
    onHandoff() {
      f.session.recordBashResult('pwd', { output: 'Fixture output', exitCode: 0, cancelled: false, truncated: false });
      api.sendMessage({ customType: 'note', content: 'Fixture note', display: false });
    },
  });
  f.replies.push(batch(compact()));
  await f.run('Next: ' + task);
  assert.deepEqual(f.outcomes, ['error']);
  assert.equal(f.handoffs.length, 1);
  assert.equal(f.chats.length, 3);
  assert.match(JSON.stringify(f.chats.at(-1)), /Fixture output/);
  assert.match(JSON.stringify(f.chats.at(-1)), /Fixture note/);
});

test('Checkpoints: pruning a tool result preserves the postponed standalone continuation', async t => {
  const f = await unavailableHandoff(t, { last: [pi => pi.on('agent_before_settle', ({ context, entries }) => {
    if (context.contextMessages.at(-1)?.role !== 'toolResult') return;
    const result = context.contextEntries.findLast(e => e.messages.at(-1)?.role === 'toolResult');
    const replacement = { content: [{ type: 'text', text: 'pruned' }] };
    return { entries: [...entries, { type: 'context_edit', targetId: result.sourceEntry.id, replacement }] };
  })] });
  f.replies.push(threshold());
  await f.run('Next: ' + task);
  assert.deepEqual(f.outcomes, ['error']);
  assert.equal(f.handoffs.length, 1);
  assert.equal(f.chats.length, 3);
  assert.equal(text(f.chats.at(-1).findLast(m => m.role === 'toolResult')), 'pruned');
  assert.equal(f.session.getLastAssistantText(), 'Finished.');
});

// Pi rechecks the threshold after Session sends the continuation, then starts
// the turn whatever that recheck reported.
for (const [stage, change] of [
  ['session_compact_failed', 'abort'], ['session_compact_failed', 'branch'], ['session_compact_failed', 'model'],
  ['before_agent_start', 'cancel'], ['before_agent_start', 'branch'], ['before_agent_start', 'model'],
  ['turn_start', 'model'], ['turn_start', 'branch'], ['message_start', 'branch'],
]) {
  test(`Checkpoints: late ${change} change in ${stage} stops the continuation`, async t => {
    let failures = 0, changed = 0;
    const between = stage === 'turn_start';
    const observer = pi => pi.on(stage, async event => {
      if (stage === 'session_compact_failed' && ++failures !== 2) return;
      if (stage === 'before_agent_start' && event.messageType !== 'custom') return;
      if (stage === 'message_start' && event.message.customType !== 'bitter-pi:compact') return;
      if (!armed || changed) return;
      changed++;
      await lateChanges[change](f);
    });
    let armed = false;
    // Exercise a turn_start listener between Session and Checkpoints as well.
    const f = await unavailableHandoff(t, {
      onHandoff() { armed = true; },
      sessionFirst: between, last: [observer],
    });
    f.replies.push(threshold());
    await f.run('Next: ' + task);
    assert.equal(changed, 1);
    assert.deepEqual(f.outcomes, ['cancelled']);
    assert.equal(f.native.length, 2);
    assert.equal(f.handoffs.length, 1);
    assert.equal(f.chats.length, 2);
    assert.equal(f.events.findLast(e => e.type === 'agent_settled').aborted, true);
    if (change === 'branch') {
      await f.run('Unrelated.');
      assert.equal(f.chats.length, 3);
      assert.deepEqual(f.chats.at(-1).filter(m => m.role === 'user').map(text).slice(-2),
        ['Compaction cancelled.', 'Unrelated.']);
    }
    assert.deepEqual(f.continuations.map(m => m.content), ['Compaction cancelled.']);
  });
}

test('Checkpoints: a steer cannot bypass a late switch between Session and Checkpoints', async t => {
  let armed = false;
  const f = await unavailableHandoff(t, {
    sessionFirst: true,
    onHandoff() { armed = true; return f.session.steer('Revision'); },
    last: [pi => pi.on('turn_start', () => { if (armed) lateChanges.branch(f); })],
  });
  f.replies.push(threshold());
  await f.run('Next: ' + task);
  assert.equal(f.handoffs.length, 1);
  assert.equal(f.chats.length, 2);
  assert.deepEqual(f.outcomes, ['cancelled']);
});

for (const action of ['user abort', 'change branch', 'branch at manual compaction_end']) {
  test(`Checkpoints: ${action} still cancels standalone work`, async t => {
    let aborted;
    const f = await unavailableHandoff(t, { onHandoff(signal) {
      if (action === 'user abort') {
        aborted = f.session.abort();
        assert(signal.aborted);
      }
      if (action === 'change branch') f.session.sessionManager.branch(f.cuts[0].id);
    } });
    if (action === 'branch at manual compaction_end') f.session.subscribe(e => {
      if (e.type === 'compaction_end') f.session.sessionManager.branch(f.cuts[0].id);
    });
    f.replies.push(action === 'change branch' ? threshold() : batch(compact()));
    await f.run('Next: ' + task);
    await aborted;
    assert.deepEqual(f.outcomes, ['cancelled']);
    assert.equal(f.handoffs.length, 1);
    assert.equal(f.chats.length, 2);
    assert.equal(f.continuations.length + f.summaries.length, 0);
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
    const info = fauxToolCall('session', {});
    const calls = order === 'twice' ? [compact(), compact()] : order === 'first' ? [compact(), info] : [info, compact()];
    const f = await compactFixture(t, { replies: [batch(...calls)] });
    await f.run();
    assertNoRequest(f);
    assert.deepEqual(f.results.map(r => [r.toolCallId, r.isError]), calls.map(c => [c.id, c.name === 'compact']));
    assert.equal(f.chats.length, 2, 'ordinary tool-result turn should still run');
    assert.equal(f.events.filter(e => e.type === 'agent_start').length, 1);
  });
}

test('Code Mode only keeps compact directly visible, but a real script cannot invoke it', async t => {
  const code = `const info = await tools.session({});
    if (!info.model) throw Error('session unavailable');
    try { await tools.compact({}); return 'unexpected success'; }
    catch (e) { return 'blocked: ' + e.message; }`;
  const f = await compactFixture(t, { code: 'only', replies: [batch(fauxToolCall('codemode', { code }))] });
  await f.run();
  assert(f.tools[0].includes('compact'));
  assert(!f.tools[0].includes('session'));
  assert(!f.session.getCallableToolNames().includes('compact'));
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

// Pi rechecks the still-high usage before starting the resumed turn. Neither
// attempt is a manual retry, and only the last outcome describes the context.
for (const checkpoints of [false, true]) {
  for (const outcome of ['success', 'error', 'cancelled']) {
    test(`threshold failure then ${outcome} on recheck (Checkpoints: ${checkpoints})`, async t => {
      const outcomes = [];
      const f = await compactFixture(t, {
        checkpoints, replies: [threshold()],
        fail: () => starts(f).length === 1 ? 'temporary' : outcome === 'error' && longError,
        after: [observe(outcomes)],
      });
      if (outcome === 'cancelled') f.session.subscribe(e => {
        if (e.type === 'compaction_start' && starts(f).length === 2) f.session.abortCompaction();
      });
      await f.run();
      assert.deepEqual(starts(f), ['threshold', 'threshold']);
      const ends = f.events.filter(e => e.type === 'compaction_end');
      assert.match(ends[0].errorMessage, /temporary/);
      assert.deepEqual(ends.map(e => e.aborted), [false, outcome === 'cancelled']);
      assert.deepEqual(outcomes, [outcome]);
      const success = outcome === 'success';
      const attempts = outcome === 'cancelled' ? 1 : 2;
      assert.equal(f.native.length, checkpoints ? attempts : 0);
      const failures = outcome === 'error' ? 2 : 1;
      assert.equal(f.summaries.length, checkpoints ? failures : attempts);
      const expected = checkpoints ? Array(failures).fill([31, 0.25]) : [];
      if (success) expected.push([100, 0.125]);
      assert.deepEqual(charges(f), expected);
      assert.equal(f.cuts.length, Number(success));
      assert.equal(f.continuations.length, 1);
      if (outcome === 'cancelled') {
        assert.equal(f.chats.length, 1);
        assert.equal(f.continuations[0].content, 'Compaction cancelled.');
        assert.equal(f.messages.at(-1).stopReason, 'aborted');
        assert.equal(f.messages.at(-1).usage.totalTokens, 0);
        return;
      }
      assert.equal(f.chats.length, 2);
      if (success) {
        assert.match(JSON.stringify(f.chats[1]), checkpoints ? /sealed-fixture/ : /Synthetic summary 2/);
        assert.doesNotMatch(JSON.stringify(f.chats[1]), /Previous answer/);
      } else {
        assert.match(JSON.stringify(f.chats[1]), /Previous answer/);
        assert(ends[1].errorMessage.includes(longError));
      }
      const content = success ? 'Context compacted.' : ends[1].errorMessage;
      assert.equal(f.continuations[0].content, content);
      assert.equal(text(f.chats[1].at(-1)), content);
      assert.equal(f.session.getLastAssistantText(), 'Finished.');
    });
  }
}

test('abort an intervening auto-compaction without a manual fallback', async t => {
  const f = await compactFixture(t, { replies: [threshold()] });
  f.session.subscribe(e => { if (e.type === 'compaction_start') f.session.abortCompaction(); });
  await f.run();
  assert.deepEqual(starts(f), ['threshold']);
  assert.equal(f.events.find(e => e.type === 'compaction_end').aborted, true);
  assert.equal(f.chats.length, 1);
  assert.equal(f.cuts.length + f.continuations.length, 0);
});

for (const mode of ['Pi', 'Checkpoints', 'paid fallback']) {
  test(`steering supersedes continuation but keeps the threshold cut (${mode})`, async t => {
    const checkpoints = mode !== 'Pi';
    const nativeError = mode === 'paid fallback' ? '529 Overloaded' : undefined;
    const f = await compactFixture(t, { checkpoints, nativeError, replies: [threshold()] });
    let sent;
    f.session.subscribe(e => { if (e.type === 'tool_execution_end') sent = f.session.steer('Revised task'); });
    await f.run();
    await sent;
    assert.deepEqual(starts(f), ['threshold']);
    assert.equal(f.cuts.length, 1);
    assert.equal(f.native.length, Number(checkpoints));
    assert.equal(f.summaries.length, Number(mode !== 'Checkpoints'));
    assert.equal(f.continuations.length, 0);
    assert.deepEqual(userInputs(f), ['Archived task Z71', task, 'Revised task']);
    assert.equal(f.session.getLastAssistantText(), 'Finished.');
    assert.equal(f.chats.length, 2);
    assert.equal(text(f.chats[1].at(-1)), 'Revised task');
  });
}

// Queue during an earlier tool, when the model cannot see the follow-up yet.
for (const mode of ['manual', 'threshold', 'abort', 'second compact']) {
  test(`queued follow-up takes the next turn once (${mode})`, async t => {
    const outcomes = [];
    const f = await compactFixture(t, {
      replies: [batch(fauxToolCall('session', {})), mode === 'threshold' ? threshold() : batch(compact())],
      after: [observe(outcomes), pi => pi.on('tool_call', async e => {
        if (e.toolName === 'session') await f.session.followUp('Next task');
      })],
    });
    const second = mode === 'second compact';
    if (second) f.replies.push(batch(compact()));
    let aborted;
    if (mode === 'abort') f.session.subscribe(e => { if (e.type === 'agent_end') aborted = f.session.abort(); });
    await f.run();
    await aborted;
    assert.deepEqual(f.results.map(r => r.toolName), second ? ['session', 'compact', 'compact'] : ['session', 'compact']);
    assert(f.results.every(r => !r.isError));
    assert.equal(f.chats.length, second ? 4 : 3);
    assert.doesNotMatch(JSON.stringify(f.chats[1]), /Next task/);
    assert.equal(text(f.chats[2].at(-1)), 'Next task');
    assert.deepEqual(userInputs(f), ['Archived task Z71', task, 'Next task']);
    assert.equal(f.session.pendingMessageCount, 0);
    assert.equal(f.session.getLastAssistantText(), 'Finished.');
    assert.equal(f.continuations.length, Number(second));
    assert.deepEqual(outcomes, second ? ['cancelled', 'success'] : ['cancelled']);
    if (mode === 'abort') return assertNoRequest(f);
    assert.deepEqual(starts(f), [mode === 'threshold' ? 'threshold' : 'manual']);
    assert.equal(f.cuts.length, 1);
    if (mode === 'manual') assert.equal(f.entries.at(-1), f.cuts[0]);
    if (mode === 'threshold') assert.match(JSON.stringify(f.chats[2]), /Synthetic summary 1/);
    if (second) assert.equal(text(f.chats[3].at(-1)), 'Context compacted.');
  });
}

for (const at of ['tool_execution_start', 'tool_execution_end']) {
  test(`user steering at ${at} replaces the continuation`, async t => {
    const f = await compactFixture(t);
    let sent;
    f.session.subscribe(e => { if (e.type === at) sent = f.session.steer('Revised task'); });
    await f.run();
    await sent;
    assert.equal(f.chats.length, 2);
    assert.equal(text(f.chats[1].at(-1)), 'Revised task');
    assert.equal(f.results[0].isError, false);
    assert.deepEqual(userInputs(f), ['Archived task Z71', task, 'Revised task']);
    assert.equal(f.session.pendingMessageCount, 0);
    if (at === 'tool_execution_end') return assertNoRequest(f);
    assert.deepEqual(starts(f), ['manual']);
    assert.equal(f.cuts.length, 1);
    assert.equal(f.continuations.length, 0);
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
