import assert from 'node:assert/strict';
import { test as nodeTest } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { batch, compact, compactFixture, task } from './fixtures/compact.mjs';

const test = (name, fn) => nodeTest(`compact dispatch: ${name}`, { timeout: 10000 }, fn);
const command = 'bitter-session-continue';
const lastInput = chat => chat.at(-1).content[0].text;

async function fixture(t, options = {}) {
  const outcomes = [];
  let bus;
  const f = await compactFixture(t, { ...options, after: [...(options.after ?? []), pi => {
    bus = pi.events;
    bus.on('bitter-pi:session:continuation', event => outcomes.push(event.outcome));
  }] });
  return Object.assign(f, {
    check(...expected) {
      const replies = [];
      bus.emit('bitter-pi:session:status', {
        sessionId: f.session.sessionManager.getSessionId(), respond: s => replies.push(s.continuing),
      });
      assert.deepEqual(replies, [false]);
      assert.deepEqual(outcomes, expected);
      assert(!f.messages.some(m => m.role === 'user' && JSON.stringify(m.content).includes(command)));
    },
  });
}

for (const checkpoints of [false, true]) {
  for (const kind of ['steer', 'followUp']) {
    test(`${kind} queued during manual compaction (Checkpoints: ${checkpoints})`, async t => {
      const f = await fixture(t, { checkpoints, async onSummary() {
        assert.equal(await f.session[kind]('Revision'), 'queued');
      } });
      await f.run();
      assert.equal(f.session.pendingMessageCount, 0);
      assert.equal(f.continuations.length, 1);
      assert.deepEqual(f.chats.slice(1).map(lastInput), kind === 'steer'
        ? ['Revision'] : ['Context compacted.', 'Revision']);
      f.check('success');
    });
  }

  test(`foreground prompt waits for input superseding a second cut (Checkpoints: ${checkpoints})`, async t => {
    // A second long input gives Pi another complete turn to compact.
    const evidence = 'New evidence. '.repeat(150);
    const f = await fixture(t, {
      checkpoints, bound: checkpoints,
      onSummary: () => { if (!f.cuts.length) return f.session.steer(evidence); },
      replies: [batch(compact()), batch(compact()), { content: 'Corrected.', delayed: true }],
      after: [pi => pi.on('session_compact', () => {
        if (f.cuts.length === 2) pi.sendUserMessage('Revision');
      })],
    });
    await f.run();
    assert.equal(f.session.getLastAssistantText(), 'Corrected.');
    assert.equal(f.continuations.length, 1);
    assert.deepEqual(f.chats.slice(1).map(lastInput), [evidence, 'Revision']);
    f.check('success', 'cancelled');
  });
}

for (const action of ['tree', 'switch', 'fork']) {
  for (const order of ['before', 'after']) {
    test(`veto ${action} ${order} Session keeps the cut and continuation`, async t => {
      const bound = order === 'before';
      const f = await fixture(t, { bound, [order]: [pi => pi.on(`session_before_${action}`, async () => {
        if (bound) await setImmediate();
        return { cancel: true };
      })] });
      let move;
      f.session.subscribe(e => {
        if (e.type !== 'compaction_end') return;
        if (action === 'tree') move = f.session.navigateTree(f.entries.find(e => e.message?.role === 'assistant').id);
        if (action === 'switch') move = f.runtime.newSession();
        if (action === 'fork') move = f.runtime.fork(f.entries.find(e => e.message?.role === 'user').id);
      });
      await f.run();
      assert((await move).cancelled);
      assert.equal(f.chats.length, 2);
      assert.equal(f.continuations[0].parentId, f.cuts[0].id);
      f.check('success');
    });
  }
}

for (const bound of [false, true]) {
  for (const at of ['session_compact', 'agent_settled']) {
    test(`duplicate command at ${at} during superseding cut (bound: ${bound})`, async t => {
      const revision = 'New evidence. '.repeat(150);
      const f = await fixture(t, {
        bound, replies: [batch(compact()), batch(compact())],
        after: [pi => {
          pi.on('session_compact', () => { if (f.cuts.length === 1) pi.sendUserMessage(revision); });
          pi.on(at, () => { if (f.cuts.length === 2) pi.registerCommand(command, { async handler() {} }); });
        }],
      });
      await f.run();
      assert.equal(f.cuts.length, 2);
      assert.deepEqual(f.chats.slice(1).map(lastInput), [revision]);
      assert.equal(f.continuations.length, 0);
      f.check('cancelled', 'cancelled');
    });
  }
}

for (const at of ['before', 'session_compact', 'agent_settled', 'superseded']) {
  test(`duplicate command: ${at}`, async t => {
    const f = await fixture(t, { after: [pi => {
      const collide = () => pi.registerCommand(command, { async handler() {} });
      if (at === 'before') return collide();
      if (at === 'superseded') pi.on('session_compact', () => pi.sendUserMessage('Revision'));
      pi.on(at === 'superseded' ? 'agent_settled' : at, () => { if (f.chats.length === 1) collide(); });
    }] });
    await f.run();
    assert.equal(f.continuations.length, 0);
    assert.equal(f.chats.length, at === 'before' || at === 'superseded' ? 2 : 1);
    if (at === 'superseded') assert.equal(lastInput(f.chats[1]), 'Revision');
    if (at === 'before') {
      assert(f.results[0].isError);
      assert.match(f.results[0].content[0].text, /missing or used by another extension/);
      assert.equal(f.cuts.length, 0);
      f.check();
    } else f.check('cancelled');
  });
}

test('failed preflight of a replacement prompt cannot leave dispatch armed', async t => {
  const f = await fixture(t);
  f.session.subscribe(e => {
    if (e.type !== 'compaction_end') return;
    f.modelRuntime.hasConfiguredAuth = () => false;
    f.modelRuntime.checkAuth = async () => { throw new Error('fixture declined'); };
    void f.session.prompt('Revision');
  });
  await assert.rejects(f.session.prompt(task), /fixture declined/);
  f.check('cancelled');
  f.modelRuntime.hasConfiguredAuth = () => true;
  await f.run(`/${command}`);
  assert.equal(f.chats.length, 1);
  assert.equal(f.continuations.length, 0);
});

test('reload retaining Session retires the queued continuation', async t => {
  const f = await fixture(t, { after: [pi => {
    pi.registerCommand('refresh', { handler: () => f.session.reload() });
    pi.on('session_compact', () => pi.sendUserMessage('/refresh', { expandPromptTemplates: true }));
  }] });
  await f.run();
  assert(f.events.some(e => e.type === 'session_shutdown' && e.reason === 'reload'));
  assert.equal(f.chats.length, 1);
  assert.equal(f.continuations.length, 0);
  f.check();
});
