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
    test(`${order}: a direct call ${id} keeps its result and lifetime apart from a script's nested test/1`, async t => {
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
        assert(!existsSync(nested.structuredContent.path), 'the script path outlived its script');
      });
      assert(results.every(r => !r.isError), JSON.stringify(results));
      assert.deepEqual(JSON.parse(direct.content[0].text), direct.structuredContent);
      assert(readable);
      assert.deepEqual(nested.content, []);
      assert.notEqual(nested.structuredContent.path, direct.structuredContent.path);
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

test('an empty script ID cannot reuse or retire the direct path', async t => {
  let direct, nested;
  const { events, results } = await run(t, [history], pi => {
    pi.on('tool_execution_end', e => {
      if (e.toolName !== 'history') return;
      if (e.parentToolCallId === '') nested = e.result;
      else direct = e.result;
    });
  }, [call('history', {}, { id: '/1' }), call('codemode', { code: 'return await tools.history()' }, { id: '' })], () => {
    assert(existsSync(direct.structuredContent.path));
  });
  assert.equal(results[0].isError, false);
  assert.match(JSON.stringify(nested.content), /cannot tell which Code Mode script/);
  assert.equal(direct.content.length, 1);
  assert.deepEqual(events, ['current']);
});

test('a direct read prepared after an empty script ID also has an ambiguous marker', async t => {
  const { events, results } = await run(t, [history], () => {}, [
    call('codemode', { code: 'return await tools.history()' }, { id: '' }), call('history', {}),
  ]);
  assert.deepEqual(events, []);
  for (const result of results) assert.match(JSON.stringify(result), /cannot tell which Code Mode script/);
});

test('overlapping script and ordinary parents reject ambiguous nested reads but not direct History', async t => {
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
  assert.match(JSON.stringify(nested.result.content), /cannot tell which Code Mode script/);
  assert.match(JSON.stringify(results[1]), /cannot tell which Code Mode script/);
  assert.equal(results[2].isError, false);
  assert.equal(results[2].content.length, 1);
  assert.deepEqual(events, ['current']);
});

test('simultaneous scripts with the same ID cannot silently share a snapshot', async t => {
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
  assert.deepEqual(events, []);
  for (const result of results) assert.match(JSON.stringify(result), /cannot tell which Code Mode script/);
});

test('a duplicate start cannot revoke an already published path before the last end', async t => {
  const files = historyFiles(), sm = SessionManager.inMemory();
  t.after(() => files.reset());
  files.start('a');
  const { path } = await files.get('a', sm);
  files.start('a');
  await assert.rejects(files.get('a', sm), /cannot tell which Code Mode script/);
  await files.end('a', false);
  assert(existsSync(path));
  await assert.rejects(files.get('a', sm), /cannot tell which Code Mode script/);
  await files.end('a', true);
  assert(!existsSync(path));
});

test('cancelling a cold build does not lose a duplicate script owner', async t => {
  const files = historyFiles(), sm = SessionManager.inMemory(), controller = new AbortController();
  t.after(() => files.reset());
  files.start('a');
  const pending = files.get('a', sm, controller.signal);
  files.start('a');
  controller.abort();
  await assert.rejects(pending, /abort/i);
  await files.end('a', false);
  await assert.rejects(files.get('a', sm), /cannot tell which Code Mode script/);
  await files.end('a', true);
  await assert.rejects(files.get('a', sm), /expired/);
});

test('a delayed nested call stays expired and a blocked call cannot hide a reused direct ID', async t => {
  const handlers = {}, ctx = { sessionManager: SessionManager.inMemory() };
  let tool;
  history({
    on(name, fn) { (handlers[name] ??= []).push(fn); },
    getAllTools: () => [{ name: 'codemode', exposure: 'model-only', reachesTools() {},
      parameters: Type.Object({ code: Type.String() }) }],
    events: { emit() {}, on() {} }, registerTool(t) { tool = t; },
  });
  const emit = async (name, event = {}) => { for (const fn of handlers[name] ?? []) await fn(event, ctx); };
  t.after(() => emit('session_shutdown'));
  await emit('session_start');
  const script = { toolName: 'codemode', toolCallId: 'a' };
  await emit('tool_execution_start', script);
  const nested = { toolName: 'history', toolCallId: 'a/1', parentToolCallId: 'a', input: {} };
  await emit('tool_call', nested);
  await emit('tool_call', { ...nested, input: {} }); // blocked before execute
  await emit('tool_execution_end', script);
  const execute = input => tool.execute('a/1', input, undefined, undefined, ctx);
  await assert.rejects(execute(nested.input), /History request expired/);
  assert.equal((await execute({})).content[0].type, 'text');
});
