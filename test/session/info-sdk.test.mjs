import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createAssistantMessageEventStream } from '@earendil-works/pi-ai';
import { getBuiltinModel } from '@earendil-works/pi-ai/providers/all';
import {
  createAgentSession, createCodemodeExtension, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager,
} from '@earendil-works/pi-coding-agent';

// Real Pi context estimates, tool dispatch and QuickJS; only the transport is scripted.
async function fixture(t) {
  const cwd = await mkdtemp(join(tmpdir(), 'bitter-info-'));
  t.after(() => rm(cwd, { force: true, recursive: true }));
  const model = getBuiltinModel('openai-codex', 'gpt-6-luna');
  const settingsManager = SettingsManager.inMemory({
    defaultTools: ['+codemode'], cacheWarming: 'off', retry: { enabled: false },
    compaction: { enabled: false, reserveTokens: 200, modelOverrides: {
      [`${model.provider}/${model.id}`]: { reserveTokens: 4000, keepRecentTokens: 12345 },
    } },
  });
  const resourceLoader = new DefaultResourceLoader({
    cwd, agentDir: cwd, settingsManager, noExtensions: true, noContextFiles: true,
    noSkills: true, noThemes: true, noPromptTemplates: true,
    additionalExtensionPaths: [join(import.meta.dirname, '../../extensions/session.ts')],
    extensionFactories: [createCodemodeExtension({ models: false })],
  });
  await resourceLoader.reload();
  assert.deepEqual(resourceLoader.getExtensions().errors, []);
  const modelRuntime = await ModelRuntime.create({
    authPath: join(cwd, 'empty'), modelsPath: null, modelsStorePath: join(cwd, 'catalog'), refreshOnCreate: false,
  });
  modelRuntime.hasConfiguredAuth = () => true;
  modelRuntime.checkAuth = async () => ({ type: 'api_key' });
  modelRuntime.getAuth = async () => ({ auth: { apiKey: 'offline' } });
  const usage = input => ({
    input, output: 2, cacheRead: 3, cacheWrite: 4, totalTokens: input + 9,
    cost: { input: 0.125, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.125 },
  });
  const answer = (input, call) => ({
    role: 'assistant', api: model.api, provider: model.provider, model: model.id, timestamp: Date.now(),
    usage: usage(input), stopReason: call ? 'toolUse' : 'stop',
    content: [call ? { type: 'toolCall', id: `c${input}`, ...call } : { type: 'text', text: 'done' }],
  });
  const script = [
    { name: 'session', arguments: {} },
    { name: 'codemode', arguments: { code: `const s = await tools.session({});
      return [s.usage.lastInference.input, s.usage.sinceInput.direct.input, s.usage.session.direct.input,
        s.usage.session.subagents.input, s.context.autoCompaction, s.context.threshold, s.context.keepRecentTokens];` } },
  ];
  let turns = 0;
  modelRuntime.streamSimple = () => {
    const stream = createAssistantMessageEventStream();
    const message = answer(++turns, script.shift());
    stream.push({ type: 'start', partial: message });
    stream.push({ type: 'done', reason: message.stopReason, message });
    stream.end();
    return stream;
  };
  const sm = SessionManager.inMemory(cwd);
  sm.appendMessage({ role: 'user', content: 'PRIVATE old input', timestamp: Date.now() });
  sm.appendMessage(answer(10));
  sm.appendUsage('subagent', 'child', 'model', usage(7));
  sm.appendCompaction('checkpoint', null, 8500);
  const { session } = await createAgentSession({
    cwd, agentDir: cwd, sessionManager: sm, resourceLoader, settingsManager, modelRuntime, model,
  });
  t.after(async () => {
    await session.extensionRunner.emit({ type: 'session_shutdown', reason: 'quit' });
    session.dispose();
  });
  const errors = [];
  await session.bindExtensions({ mode: 'rpc', onError: e => errors.push(e.error) });
  assert.ok(session.getActiveToolNames().includes('session'));
  assert.ok(session.getCallableToolNames().includes('session'));
  const snapshot = async () => {
    const tool = session.getToolDefinition('session');
    const ctx = session.extensionRunner.createContext();
    return (await tool.execute('snapshot', {}, undefined, undefined, ctx)).structuredContent;
  };
  return { session, sm, answer, snapshot, errors, get turns() { return turns; } };
}

test('session retains the window when missing post-compaction usage breaks Pi context estimation', async t => {
  const { session, sm, answer, snapshot } = await fixture(t);
  const { contextWindow } = session.getContextUsage();
  const legacy = answer(1);
  delete legacy.usage;
  sm.appendMessage(legacy);
  assert.throws(() => session.getContextUsage(), TypeError);

  const { context } = await snapshot();
  assert.equal(context.used, null);
  assert.equal(context.remaining, null);
  assert.equal(context.window, contextWindow);
});

test('standalone Session works directly and in Code Mode, without adding usage', { timeout: 20000 }, async t => {
  const f = await fixture(t);
  const { session, snapshot, errors } = f;
  const before = await snapshot();
  assert.equal(before.usage.lastInference.input, 10);
  assert.deepEqual(before.context, {
    used: null, window: session.getContextUsage().contextWindow, remaining: null,
    autoCompaction: false, threshold: null, reserve: 4000, keepRecentTokens: 12345,
  });
  const results = [];
  session.subscribe(e => {
    if (e.type === 'tool_execution_end' && !e.parentToolCallId) results.push(e.result);
  });
  await session.prompt('run offline test');
  assert.deepEqual(errors, []);
  assert.equal(f.turns, 3);
  assert.equal(results.length, 2);
  const [direct, code] = results;
  assert.deepEqual(JSON.parse(direct.content[0].text), direct.structuredContent);
  assert.equal(direct.structuredContent.usage.sinceInput.direct.input, 1);
  assert.match(code.content.map(block => block.text).join(''), /\[2,3,13,7,false,null,12345\]/);
  assert.doesNotMatch(JSON.stringify(results), /PRIVATE/);
  const stats = session.getSessionStats();
  const after = await snapshot();
  assert.equal(after.context.used, stats.contextUsage.tokens);
  assert.equal(after.model.thinking, session.thinkingLevel);
  const { direct: own, subagents } = after.usage.session;
  for (const key of ['input', 'output', 'cacheRead', 'cacheWrite']) {
    assert.equal(own[key] + subagents[key], stats.tokens[key]);
  }
  assert.equal(own.costUsd + subagents.costUsd, stats.cost);
  assert.equal(stats.tokens.input, 23);
});
