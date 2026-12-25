// Real Pi session, loader, nested tool pipeline and QuickJS runtime. Only the model is scripted.
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createAssistantMessageEventStream } from '@earendil-works/pi-ai';
import { getBuiltinModel } from '@earendil-works/pi-ai/providers/all';
import {
  createAgentSession,
  createCodemodeExtension,
  DefaultResourceLoader,
  ModelRuntime,
  SessionManager,
  SettingsManager,
} from '@earendil-works/pi-coding-agent';

const model = getBuiltinModel('openai-codex', 'gpt-6-luna');
export const user = (content) => ({ role: 'user', content, timestamp: Date.now() });
export const result = (toolName, text, id) => ({
  role: 'toolResult',
  toolName,
  toolCallId: id,
  isError: false,
  timestamp: Date.now(),
  content: [{ type: 'text', text }],
});
export function assistant(content) {
  return {
    role: 'assistant',
    content,
    api: model.api,
    model: model.id,
    provider: model.provider,
    timestamp: Date.now(),
    stopReason: content.some((c) => c.type === 'toolCall') ? 'toolUse' : 'stop',
    usage: {
      input: 1,
      output: 1,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 2,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
  };
}
export async function fixture(seed, extra = [], { customTools, respond } = {}) {
  const cwd = await mkdtemp(join(tmpdir(), 'pi-test-history-'));
  const sm = SessionManager.inMemory(cwd);
  const settingsManager = SettingsManager.inMemory({
    defaultTools: ['+codemode'],
    cacheWarming: 'off',
    retry: { enabled: true, baseDelayMs: 1, maxRetries: 1 },
    compaction: { enabled: false },
  });
  const runtime = await ModelRuntime.create({
    authPath: join(cwd, 'empty'),
    modelsPath: null,
    modelsStorePath: join(cwd, 'catalog'),
    refreshOnCreate: false,
  });
  runtime.hasConfiguredAuth = () => true;
  runtime.checkAuth = async () => ({ type: 'api_key' });
  runtime.getAuth = async () => ({ auth: { apiKey: 'offline' } });
  const resourceLoader = new DefaultResourceLoader({
    cwd,
    agentDir: cwd,
    settingsManager,
    noExtensions: true,
    noContextFiles: true,
    noSkills: true,
    noThemes: true,
    noPromptTemplates: true,
    additionalExtensionPaths: [join(import.meta.dirname, '../../extensions/history.ts')],
    extensionFactories: [createCodemodeExtension({ models: false }), ...extra],
  });
  await resourceLoader.reload();
  assert.deepEqual(resourceLoader.getExtensions().errors, []);
  const ids = await seed(sm, cwd);
  sm.appendCompaction('Fixture checkpoint.', null, 50000);
  let script,
    seq = 0,
    sent,
    elapsed,
    calls,
    output;
  runtime.streamSimple = (_model, ctx) => {
    const stream = createAssistantMessageEventStream();
    const m = respond?.(ctx) ?? assistant(
      script
        ? [{ type: 'toolCall', id: `code${++seq}`, name: 'codemode', arguments: { code: script } }]
        : [{ type: 'text', text: 'done' }],
    );
    if (script) script = null;
    else sent = ctx.messages;
    stream.push({ type: 'start', partial: m });
    if (m.stopReason === 'error') stream.push({ type: 'error', reason: 'error', error: m });
    else stream.push({ type: 'done', reason: m.stopReason, message: m });
    stream.end();
    return stream;
  };
  const { session } = await createAgentSession({
    model,
    modelRuntime: runtime,
    customTools,
    sessionManager: sm,
    cwd,
    agentDir: cwd,
    settingsManager,
    resourceLoader,
  });
  const errors = [];
  await session.bindExtensions({ mode: 'rpc', onError: (e) => errors.push(e.error) });
  assert(session.getActiveToolNames().includes('history'));
  assert(session.getCallableToolNames().includes('history'));
  session.subscribe((e) => {
    if (e.type === 'tool_execution_start' && e.toolName === 'codemode') elapsed = performance.now();
    if (e.type === 'tool_execution_end') {
      if (e.toolName === 'codemode') {
        elapsed = performance.now() - elapsed;
        output = e.result;
      }
      if (e.parentToolCallId) calls++;
    }
  });
  return {
    sm,
    session,
    ids,
    cwd,
    async run(code) {
      script = code;
      sent = null;
      output = null;
      calls = 0;
      await session.prompt('run offline test');
      assert.deepEqual(errors, []);
      assert(output, 'No Code Mode result');
      const text = output.content.map((c) => c.text).join('\n');
      assert.match(text, /Script completed/, text.slice(-1200));
      return { text, sent, elapsed, calls };
    },
    async close() {
      await session.extensionRunner.emit({ type: 'session_shutdown', reason: 'quit' });
      session.dispose();
      await rm(cwd, { recursive: true, force: true });
    },
  };
}
