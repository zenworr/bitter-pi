import assert from 'node:assert/strict';
import { setImmediate } from 'node:timers/promises';
import test from 'node:test';
import { contentText, fauxAssistantMessage } from '@earendil-works/pi-ai';
import { call, launch, open, workspace } from './fixture.mjs';

// A scripted provider uses each receipt; observe lifecycle evidence independently of the UI.
for (const stage of ['healthy', 'first-status', 'first-widget', 'last-status', 'last-widget', 'usage-warning', 'headless-warning'])
  test(`Agents retain receipts, accounting and capacity: ${stage}`, { timeout: 10000 }, async t => {
    const diagnostics = t.mock.method(console, 'error', () => {});
    const release = Promise.withResolvers();
    const failures = [], warnings = [], starts = [], shutdown = [], dispatches = [], receipts = [];
    function paint(key, value) {
      if (`${value ? 'first' : 'last'}-${key}` !== stage || failures.length) return;
      failures.push(stage);
      throw Error(`paint broke: ${stage}`);
    }
    const uiContext = stage === 'headless-warning' ? undefined : {
      setStatus(_, value) { paint('status', value); }, setWidget(_, value) { paint('widget', value); },
      notify(message) { warnings.push(message); if (stage === 'usage-warning') throw Error('notification broke'); },
    };
    const root = await open(t, {
      cwd: workspace(), profiles: { first: {}, next: {} }, uiContext,
      settings: { maxConcurrent: 1, reportUsage: true, widgetMode: 'all' },
      extensions: [pi => pi.events.on('bitter-pi:agents:start', e => starts.push(e.id))],
      childExtensions: [pi => { pi.on('session_shutdown', (_, ctx) => { shutdown.push(ctx.sessionManager.getSessionId()); }); }],
      async respond({ stage: who, messages, results }) {
        if (who !== 'root') {
          dispatches.push(who);
          if (who === 'first') await release.promise;
          const answer = fauxAssistantMessage(`reply:${who}`);
          answer.usage.input = answer.usage.totalTokens = 123;
          return answer;
        }
        if (results.wait) return results.wait;
        const last = messages.at(-1);
        if (last.role === 'toolResult') {
          const text = contentText(last.content);
          receipts.push(last.isError ? text : JSON.parse(text));
        }
        if (!receipts.length) return call('agent_run', launch('first'));
        if (receipts.length === 1) return call('agent_run', launch('next'));
        release.resolve();
        return call('wait', { completionOf: receipts.map((x, i) => x.id ?? starts[i]), timeout_ms: 5000 });
      },
    });
    if (stage.endsWith('-warning')) {
      const sm = root.session.sessionManager, append = sm.appendUsage.bind(sm);
      sm.appendUsage = (...args) => { sm.appendUsage = append; append(...args); throw Error('usage confirmation failed'); };
    }
    let results;
    try { results = JSON.parse(await root.prompt()).results; }
    finally { release.resolve(); }
    await setImmediate();
    const { session } = root, ctx = session.extensionRunner.createToolContext('check');
    const snapshot = (await session.getToolDefinition('processes').execute('check', {}, undefined, undefined, ctx)).structuredContent;
    const saved = session.sessionManager.getBranch().filter(e => e.type === 'usage' && e.kind === 'subagent');
    await root.close();
    const ended = root.events.filter(e => e.type === 'agents:end');
    const evidence = diagnostics.mock.calls.flatMap(c => c.arguments).map(String).join('\n');
    if (stage.endsWith('-warning')) {
      assert.match(evidence, /usage confirmation failed/);
      if (uiContext) {
        assert.match(warnings[0], /usage confirmation failed/);
        assert.match(evidence, /notification broke/);
      } else assert.deepEqual(warnings, []);
    } else if (stage !== 'healthy') {
      assert.deepEqual(failures, [stage]);
      assert.match(evidence, /paint broke/);
    } else assert.equal(evidence, '');
    assert.deepEqual(dispatches, ['first', 'next']);
    assert.deepEqual(receipts.map(r => r.id), starts);
    assert.deepEqual(receipts.map(r => r.state), ['running', 'queued']);
    assert.deepEqual(ended.map(e => e.state), ['completed', 'completed']);
    assert.deepEqual(results.map(r => r.result), ['reply:first', 'reply:next']);
    assert.deepEqual(results.map(r => r.state), ['completed', 'completed']);
    assert.equal(snapshot.freeSlots, 1);
    assert.equal(new Set(shutdown).size, 2);
    assert.equal(shutdown.length, 2);
    assert.equal(saved.length, 2);
  });

test('RPC panel clearing throws during reload with one child active; abort and shutdown still finish',
  { timeout: 10000 }, async t => {
    const diagnostics = t.mock.method(console, 'error', () => {});
    const entered = Promise.withResolvers(), release = Promise.withResolvers();
    const frames = [], lifecycle = [];
    const root = await open(t, {
      cwd: workspace(), settings: { widgetMode: 'all' },
      uiContext: {
        setStatus(_, text) {
          frames.push(['status', !!text]);
          if (!text) { release.resolve(); throw Error('cannot clear status'); }
        },
        setWidget(_, content) { frames.push(['widget', !!content]); }, notify() {},
      },
      childExtensions: [pi => {
        pi.on('input', async () => { entered.resolve(); await release.promise; lifecycle.push('released'); return { action: 'handled' }; });
        pi.on('session_shutdown', () => { lifecycle.push('closed'); });
      }],
      respond() { throw Error('no model call expected'); },
    });
    const { session } = root;
    const handle = (await session.getToolDefinition('agent_run').execute('start', launch('leaf'), undefined, undefined,
      session.extensionRunner.createToolContext('start'))).structuredContent;
    try {
      await entered.promise;
      await session.reload();
      await setImmediate();
      assert.deepEqual(frames, [['status', true], ['widget', true], ['status', false], ['widget', false]]);
      assert.deepEqual(lifecycle, ['released', 'closed']);
      assert.equal(root.events.find(e => e.id === handle.id && e.type === 'agents:end')?.state, 'stopped');
      assert.equal(root.requests.length, 0);
      assert.match(diagnostics.mock.calls[0].arguments.map(String).join(' '), /cannot clear status/);
    } finally { release.resolve(); }
  });

for (const method of ['getEditorText', 'onTerminalInput']) test(`idle ${method} failure leaves the worker result available`,
  { timeout: 10000 }, async t => {
    const warning = Promise.withResolvers();
    const { session } = await open(t, {
      cwd: workspace(), respond: () => 'done',
      uiContext: {
        setStatus() {}, getEditorText: () => 'draft',
        [method]() { throw Error('display offline'); },
        notify(message) { warning.resolve(message); },
      },
    });
    const run = async (name, args) => (await session.getToolDefinition(name).execute(name, args, undefined, undefined,
      session.extensionRunner.createToolContext(name))).structuredContent;
    const { id } = await run('agent_run', launch('leaf', { notify: true }));
    assert.match(await warning.promise, /still queued.*display offline/);
    const { results: [worker] } = await run('wait', { completionOf: id, timeout_ms: 0 });
    assert.equal(worker.state, 'completed');
    assert.equal(worker.result, 'done');
  });
