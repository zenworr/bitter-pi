import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fauxAssistantMessage as reply, fauxProvider, fauxToolCall as call, InMemoryCredentialStore } from '@earendil-works/pi-ai';
import { createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager } from '@earendil-works/pi-coding-agent';
import { Type } from 'typebox';
import browser from '../../src/browser/index.ts';
import computer from '../../src/computer/index.ts';

for (const [name, register] of Object.entries({ browser, computer })) {
  test(`${name}: parallel direct and nested calls can share the same Pi ID`, async t => {
    const cwd = mkdtempSync(join(tmpdir(), 'provenance-'));
    t.after(() => rmSync(cwd, { force: true, recursive: true }));
    const faux = fauxProvider();
    const modelRuntime = await ModelRuntime.create({ credentials: new InMemoryCredentialStore(),
      modelsPath: null, modelsStorePath: join(cwd, 'catalog'), refreshOnCreate: false });
    modelRuntime.registerNativeProvider(faux.provider);
    const settingsManager = SettingsManager.inMemory({ cacheWarming: 'off', retry: { enabled: false } });
    let nested;
    const resourceLoader = new DefaultResourceLoader({
      cwd, agentDir: cwd, settingsManager, noExtensions: true, noSkills: true, noThemes: true,
      noPromptTemplates: true, noContextFiles: true,
      extensionFactories: [register, pi => pi.registerTool({
        name: 'parent', label: 'Parent', description: 'Parent', parameters: Type.Object({}),
        async execute(_id, _args, _signal, _update, ctx) {
          nested = await ctx.executeTool(name, { method: 'schema' });
          return { content: [{ type: 'text', text: 'done' }], details: {} };
        },
      })],
    });
    await resourceLoader.reload();
    assert.deepEqual(resourceLoader.getExtensions().errors, []);
    const { session } = await createAgentSession({ cwd, agentDir: cwd, modelRuntime, model: faux.getModel(),
      sessionManager: SessionManager.inMemory(cwd), noTools: 'builtin', settingsManager, resourceLoader });
    t.after(() => session.dispose());
    await session.bindExtensions({});
    // Pi prepares both calls before running either. The parent starts its child
    // (also test/1) before the already prepared direct call executes.
    faux.setResponses([reply([
      call('parent', {}, { id: 'test' }), call(name, { method: 'schema' }, { id: 'test/1' }),
    ], { stopReason: 'toolUse' }), reply('done')]);
    await session.prompt('test');
    const direct = session.messages.find(m => m.role === 'toolResult' && m.toolCallId === 'test/1');
    assert.equal(direct.isError, false);
    assert.equal(nested.isError, false);
    assert.deepEqual([direct.content.length, nested.result.content.length], [1, 0]);
    assert.deepEqual(JSON.parse(direct.content[0].text), nested.result.structuredContent);
  });

  test(`${name}: blocked or cancelled nested calls cannot hide a later direct result`, async () => {
    const hooks = {};
    let tool;
    register({
      on(event, handler) { hooks[event] = handler; },
      registerCommand() {}, registerTool(definition) { tool = definition; },
      events: { emit() {} },
    });
    const ctx = { sessionManager: { getSessionId: () => 's' } };
    const run = new AbortController();
    hooks.agent_start({}, run);
    const start = (parentToolCallId, toolName = name) => {
      const input = { method: 'schema' };
      hooks.tool_call({ toolName, toolCallId: 'opaque/7', parentToolCallId, input });
      return input;
    };
    const schema = input => tool.execute('opaque/7', input, undefined, undefined, ctx);
    start('parent'); // blocked before execute
    assert.equal((await schema(start())).content[0].type, 'text');
    assert.equal((await schema(start('parent', 'other'))).content[0].type, 'text');
    const child = start('parent');
    assert.deepEqual((await schema(child)).content, []);
    assert.equal((await schema(child)).content[0].type, 'text');
    start('parent'); // aborted before execute, without waiting for settlement
    run.abort();
    hooks.agent_start({}, new AbortController());
    assert.equal((await schema(start())).content[0].type, 'text');
    hooks.agent_settled();
  });
}
