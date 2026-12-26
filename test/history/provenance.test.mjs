// Real Pi sessions. Provider call IDs are opaque: a direct call can have the same ID as a nested one.
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fauxAssistantMessage as reply, fauxProvider, fauxToolCall as call, InMemoryCredentialStore } from '@earendil-works/pi-ai';
import { createAgentSession, createCodemodeExtension, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager } from '@earendil-works/pi-coding-agent';
import { Type } from 'typebox';
import history, { historyFiles } from '../../src/history/index.ts';
import { registerHistory } from '../../src/shared/history-tool.ts';

const lines = path => readFileSync(path, 'utf8').trim().split('\n').length;
const agents = pi => pi.on('session_start', (_, ctx) => registerHistory(pi, ctx, {
  agent: async id => ({ path: `/synthetic/${id}`, count: 7 }),
}));

// Runs one batch of calls. `next` sees the files as the following model request would.
async function run(t, contributors, extension, calls, next = () => {}, codeMode = true) {
  const cwd = mkdtempSync(join(tmpdir(), 'history-provenance-'));
  t.after(() => rmSync(cwd, { force: true, recursive: true }));
  const faux = fauxProvider();
  const modelRuntime = await ModelRuntime.create({ credentials: new InMemoryCredentialStore(),
    modelsPath: null, modelsStorePath: join(cwd, 'catalog'), refreshOnCreate: false });
  modelRuntime.registerNativeProvider(faux.provider);
  const settingsManager = SettingsManager.inMemory({
    defaultTools: ['+codemode'], cacheWarming: 'off', retry: { enabled: false }, compaction: { enabled: false },
  });
  const events = [];
  const resourceLoader = new DefaultResourceLoader({
    cwd, agentDir: cwd, settingsManager, noExtensions: true, noSkills: true, noThemes: true,
    noPromptTemplates: true, noContextFiles: true,
    extensionFactories: [...(codeMode ? [createCodemodeExtension({ models: false })] : []), ...contributors, extension,
      pi => { pi.events.on('bitter-pi:history:exported', e => { events.push(e.source); }); }],
  });
  await resourceLoader.reload();
  assert.deepEqual(resourceLoader.getExtensions().errors, []);
  const { session } = await createAgentSession({ cwd, agentDir: cwd, modelRuntime, model: faux.getModel(),
    sessionManager: SessionManager.inMemory(cwd), settingsManager, resourceLoader });
  t.after(async () => {
    await session.extensionRunner.emit({ type: 'session_shutdown', reason: 'quit' });
    session.dispose();
  });
  await session.bindExtensions({});
  let checked = false, failure;
  faux.setResponses([reply(calls, { stopReason: 'toolUse' }), () => {
    // Pi converts thrown provider errors to assistant messages.
    try { next(); } catch (error) { failure = error; }
    checked = true;
    return reply('done');
  }]);
  await session.prompt('test');
  if (failure) throw failure;
  assert(checked, 'no second model request');
  return { events, results: session.messages.filter(m => m.role === 'toolResult') };
}

for (const [order, contributors] of Object.entries({ 'History first': [history, agents], 'Agents first': [agents, history] })) {
  for (const id of ['test/1', 'other']) {
    test(`${order}: a direct call ${id} shares a path but not reply formatting with nested test/1`, async t => {
      const started = Promise.withResolvers(), finished = Promise.withResolvers();
      let direct, nested, readable;
      const { events, results } = await run(t, contributors, pi => {
        pi.on('tool_execution_start', e => { if (e.parentToolCallId) started.resolve(); });
        // Overlap both ways: the nested call starts before the direct one ends, and executes after it.
        pi.on('tool_call', async e => { if (e.parentToolCallId) await finished.promise; });
        pi.on('tool_result', async e => {
          if (e.toolName !== 'history') return;
          if (e.parentToolCallId) { nested = e; readable = existsSync(e.structuredContent.path); }
          else { direct = e; await started.promise; }
        });
        pi.on('tool_execution_end', e => { if (e.toolName === 'history' && !e.parentToolCallId) finished.resolve(); });
      }, [call('codemode', { code: 'return (await tools.history()).count' }, { id: 'test' }), call('history', {}, { id })], () => {
        assert.equal(lines(direct.structuredContent.path), direct.structuredContent.count);
        assert.equal(lines(nested.structuredContent.path), nested.structuredContent.count);
      });
      assert(results.every(r => !r.isError), JSON.stringify(results));
      assert.deepEqual(JSON.parse(direct.content[0].text), direct.structuredContent);
      assert(readable);
      assert.deepEqual(nested.content, []);
      assert.equal(nested.structuredContent.path, direct.structuredContent.path);
      assert(!existsSync(direct.structuredContent.path), 'the direct path outlived the run');
      assert.deepEqual(events, ['current', 'current']);
    });

    test(`${order}: another tool can call history beside a direct call ${id}`, async t => {
      const nested = [];
      const { events, results } = await run(t, contributors, pi => pi.registerTool({
        name: 'parent', label: 'Parent', description: 'Parent', parameters: Type.Object({}),
        async execute(_id, _args, _signal, _update, ctx) {
          for (const args of [{ id: 'agent' }, {}]) nested.push(await ctx.executeTool('history', args));
          return { content: [{ type: 'text', text: 'done' }], details: {} };
        },
      }), [call('parent', {}, { id: 'test' }), call('history', { id: 'agent' }, { id })], () => {
        const { path, count } = nested[1].result.structuredContent;
        assert.equal(lines(path), count, 'not a script: the path lasts for the run');
      });
      assert(nested.every(n => !n.isError), JSON.stringify(nested));
      assert.deepEqual(nested.map(n => n.result.content), [[], []]);
      const agent = { path: '/synthetic/agent', count: 7 };
      assert.deepEqual(nested[0].result.structuredContent, agent);
      assert.deepEqual(JSON.parse(results.find(r => r.toolCallId === id).content[0].text), agent);
      assert(!existsSync(nested[1].result.structuredContent.path));
      assert.deepEqual(events.sort(), ['agent', 'agent', 'current']);
    });
  }
}

test('a foreign tool named codemode gets a run-lived nested History path', async t => {
  let nested;
  await run(t, [history], pi => pi.registerTool({
    name: 'codemode', label: 'Other', description: 'Other', parameters: Type.Object({}),
    async execute(_id, _args, _signal, _update, ctx) {
      nested = await ctx.executeTool('history', {});
      return { content: [], details: {} };
    },
  }), [call('codemode', {})], () => {
    assert(existsSync(nested.result.structuredContent.path));
  }, false);
  assert.deepEqual(nested.result.content, []);
  assert(!existsSync(nested.result.structuredContent.path));
});

for (const scriptFirst of [true, false]) test(`an empty script ID shares the run path (script first: ${scriptFirst})`, async t => {
  let direct, nested;
  const calls = [call('codemode', { code: 'return await tools.history()' }, { id: '' }), call('history', {}, { id: '/1' })];
  const { events, results } = await run(t, [history], pi => {
    pi.on('tool_execution_end', e => {
      if (e.toolName !== 'history') return;
      if (e.parentToolCallId === '') nested = e.result;
      else direct = e.result;
    });
  }, scriptFirst ? calls : calls.reverse(), () => {
    assert(existsSync(direct.structuredContent.path));
    assert.deepEqual(nested.structuredContent, direct.structuredContent);
  });
  assert(results.every(r => !r.isError), JSON.stringify(results));
  assert.deepEqual(JSON.parse(direct.content[0].text), direct.structuredContent);
  assert.deepEqual(events, ['current', 'current']);
  assert(!existsSync(direct.structuredContent.path));
});

test('overlapping script and ordinary parents with the same ID can both read beside direct History', async t => {
  const ready = Promise.withResolvers();
  let calls = 0, nested;
  const { events, results } = await run(t, [history], pi => {
    pi.on('tool_execution_start', async e => {
      if (e.toolName !== 'history' || e.parentToolCallId !== 'same') return;
      if (++calls === 2) ready.resolve();
      await ready.promise;
    });
    pi.registerTool({
      name: 'parent', label: 'Parent', description: 'Parent', parameters: Type.Object({}),
      async execute(_id, _args, _signal, _update, ctx) {
        nested = await ctx.executeTool('history', {});
        return { content: [], details: {} };
      },
    });
  }, [call('parent', {}, { id: 'same' }), call('codemode', { code: 'return await tools.history()' }, { id: 'same' }),
    call('history', {}, { id: 'same/1' })]);
  assert.equal(calls, 2);
  assert.deepEqual(nested.result.content, []);
  assert(results.every(r => !r.isError), JSON.stringify(results));
  const view = JSON.parse(results[2].content[0].text);
  assert.deepEqual(JSON.parse(results[1].content.at(-1).text), view);
  assert.deepEqual(nested.result.structuredContent, view);
  assert(!existsSync(view.path));
  assert.deepEqual(events, ['current', 'current', 'current']);
});

test('simultaneous scripts with the same ID can return the shared file', async t => {
  const ready = Promise.withResolvers();
  let calls = 0;
  const { events, results } = await run(t, [history], pi => {
    pi.on('tool_call', async e => {
      if (e.toolName !== 'history') return;
      if (++calls === 2) ready.resolve();
      await ready.promise;
    });
  }, [1, 2].map(() => call('codemode', { code: 'return await tools.history()' }, { id: 'same' })));
  assert.equal(calls, 2);
  assert.deepEqual(events, ['current', 'current']);
  assert(results.every(r => !r.isError), JSON.stringify(results));
  const [a, b] = results.map(r => JSON.parse(r.content.at(-1).text));
  assert.deepEqual(a, b);
  assert(!existsSync(a.path));
});

test('an abandoned cold export cannot revoke a replacement run file', async t => {
  const files = historyFiles(), sm = SessionManager.inMemory(), controller = new AbortController();
  t.after(files.reset);
  const pending = files.get(sm, controller.signal);
  controller.abort();
  const replacement = files.get(sm);
  await assert.rejects(pending, /abort/i);
  const { path } = await replacement;
  assert(existsSync(path));
  await files.close();
  assert(!existsSync(path));
});

test('duplicate starts, a failed script and a blocked call cannot revoke or hide a later result', async t => {
  const handlers = {}, ctx = { sessionManager: SessionManager.inMemory() };
  let tool;
  history({
    on(name, fn) { (handlers[name] ??= []).push(fn); },
    events: { emit() {}, on() {} }, registerTool(t) { tool = t; },
  });
  const emit = async (name, event = {}) => { for (const fn of handlers[name] ?? []) await fn(event, ctx); };
  t.after(() => emit('session_shutdown'));
  await emit('session_start');
  const script = { toolName: 'codemode', toolCallId: 'a' };
  const execute = input => tool.execute('a/1', input, undefined, undefined, ctx);
  await emit('tool_execution_start', script);
  const first = await execute({});
  await emit('tool_execution_start', script);
  const nested = { toolName: 'history', toolCallId: 'a/1', parentToolCallId: 'a', input: {} };
  await emit('tool_call', nested);
  await emit('tool_call', { ...nested, input: {} }); // blocked before execute
  await emit('tool_execution_end', { ...script, isError: true });
  assert(existsSync(first.structuredContent.path));
  await emit('tool_execution_end', script);
  const delayed = await execute(nested.input);
  assert.deepEqual(delayed.content, []);
  assert.deepEqual(delayed.structuredContent, first.structuredContent);
  assert.deepEqual(JSON.parse((await execute({})).content[0].text), first.structuredContent);
  await emit('agent_settled');
  assert(!existsSync(first.structuredContent.path));
});
