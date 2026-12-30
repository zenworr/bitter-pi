import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fauxAssistantMessage, fauxProvider, fauxToolCall, getCurrentSystemPrompt, InMemoryCredentialStore } from '@earendil-works/pi-ai';
import { createAgentSession, DefaultResourceLoader, initTheme, ModelRuntime, SessionManager, SettingsManager } from '@earendil-works/pi-coding-agent';
import system from '../../extensions/system.ts';
import { registerInfo } from '../../src/session/info.ts';
import { scope } from '../../src/agents/scope.ts';

initTheme('dark');
const normal = 'Pi automatically compacts above 255,616 tokens. Compaction summarizes older messages while keeping approximately 20,000 tokens of recent messages verbatim.';
const other = normal.replace('255,616', '94,444').replace('20,000', '3,500');
const compaction = { reserveTokens: 16384, keepRecentTokens: 20000, modelOverrides: {
  'faux/other': { reserveTokens: 5556, keepRecentTokens: 3500 },
  'faux/router': { reserveTokens: 4321 },
} };

async function fixture(t, settings = compaction) {
  const cwd = mkdtempSync(join(tmpdir(), 'bitter-facts-'));
  t.after(() => rmSync(cwd, { force: true, recursive: true }));
  const faux = fauxProvider({ tokensPerSecond: 100000, models: [{ id: 'normal', contextWindow: 272000 }, { id: 'other', contextWindow: 100000 }] });
  const modelRuntime = await ModelRuntime.create({ credentials: new InMemoryCredentialStore(), modelsPath: null, refreshOnCreate: false });
  modelRuntime.registerNativeProvider(faux.provider);
  await modelRuntime.setRuntimeApiKey('faux', 'test');
  const model = faux.getModel();
  modelRuntime.registerVirtualModel({ provider: 'faux', id: 'router', name: 'Router', contextWindow: 400000,
    route: () => ({ model, thinkingLevel: 'off' }) });
  await modelRuntime.refresh({ allowNetwork: false });
  const settingsManager = SettingsManager.inMemory({ compaction: settings, retry: { enabled: false } });
  const resourceLoader = new DefaultResourceLoader({ cwd, agentDir: cwd, settingsManager, noExtensions: true,
    noSkills: true, noThemes: true, noContextFiles: true, noPromptTemplates: true, extensionFactories: [system, registerInfo] });
  await resourceLoader.reload();
  async function open(options) {
    const { session } = await createAgentSession({ cwd, agentDir: cwd, modelRuntime, model, resourceLoader, settingsManager,
      sessionManager: SessionManager.inMemory(cwd), ...options });
    const errors = [];
    await session.bindExtensions({ onError: e => errors.push(e.error) });
    t.after(async () => {
      await session.extensionRunner.emit({ type: 'session_shutdown', reason: 'quit' });
      session.dispose();
      assert.deepEqual(errors, []);
    });
    return session;
  }
  async function run(session, ...steps) {
    const requests = [];
    faux.setResponses([...steps, null].map(step => async ({ messages }) => {
      requests.push(structuredClone(messages));
      if (!step) return fauxAssistantMessage('ok');
      await step();
      return fauxAssistantMessage(fauxToolCall('ls', {}), { stopReason: 'toolUse' });
    }));
    await session.prompt('check');
    assert.equal(session.getLastAssistantText(), 'ok');
    assert.equal(requests.length, steps.length + 1);
    for (const m of requests.at(-1)) if (m.role === 'toolResult') assert.equal(m.isError, false);
    return requests;
  }
  return { cwd, open, run, model, settingsManager, second: faux.getModel('other'), router: modelRuntime.getModel('faux', 'router') };
}

function check(messages, fact) {
  const text = getCurrentSystemPrompt(messages);
  assert.ok(text.includes(fact), text);
  assert.equal(text.match(/Compaction summarizes/g)?.length, 1);
}

test('provider gets stable prefixes and current compaction settings across early and late switches', async t => {
  const { open, run, model, second } = await fixture(t);
  const session = await open();
  session.setActiveToolsByName(['ls']);
  const idle = () => {};
  for (const steps of [[idle, () => session.setModel(second), idle], [() => session.setModel(second), idle]]) {
    await session.setModel(model);
    const requests = await run(session, ...steps);
    for (const [i, messages] of requests.entries()) {
      check(messages, i < steps.length - 1 ? normal : other);
      if (i) assert.deepEqual(messages.slice(0, requests[i - 1].length), requests[i - 1]);
    }
    const [next] = await run(session);
    check(next, other);
    assert.deepEqual(next.slice(0, requests.at(-1).length), requests.at(-1));
  }
});

test('a settings change during a tool loop updates the next request without rewriting earlier facts', async t => {
  const { open, run, settingsManager } = await fixture(t);
  const session = await open();
  session.setActiveToolsByName(['ls']);
  const requests = await run(session, () => {}, () => settingsManager.setCompactionEnabled(false), () => {});
  const [next] = await run(session);
  const changed = normal.replace('Pi automatically compacts above 255,616 tokens.', 'Automatic compaction is disabled.');
  for (const [i, messages] of [...requests, next].entries()) {
    check(messages, i < 2 ? normal : changed);
    if (i) assert.deepEqual(messages.slice(0, requests[i - 1].length), requests[i - 1]);
  }
});

test('a virtual selection uses the routing rule rather than any one physical or advertised window', async t => {
  const { open, run, router } = await fixture(t);
  const session = await open({ model: router });
  const [messages] = await run(session);
  check(messages, normal.replace('255,616', 'the routed model’s context window minus 4,321'));
  const tool = session.getToolDefinition('session');
  const { structuredContent: { context } } = await tool.execute('snapshot', {}, undefined, undefined, session.extensionRunner.createContext());
  assert.equal(context.window, 272000);
  assert.equal(context.threshold, 272000 - 4321);
  assert.equal(context.keepRecentTokens, 20000);
});

test('disabled automatic compaction and zero retention are distinct from defaults', async t => {
  const { open, run } = await fixture(t, { enabled: false, keepRecentTokens: 0 });
  const [messages] = await run(await open());
  check(messages, 'Automatic compaction is disabled. Compaction summarizes older messages. The recent-message retention target is 0 tokens.');
  assert.doesNotMatch(getCurrentSystemPrompt(messages), /automatically compacts above|approximately/);
});

test('append children rebuild the facts for their own settings and model on warm and cold starts', async t => {
  const { cwd, open, run, model, second } = await fixture(t);
  const [parent] = await run(await open());
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = cwd;
  t.after(() => { if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = previous; });
  writeFileSync(join(cwd, 'settings.json'), JSON.stringify({ compaction: { ...compaction, keepRecentTokens: 1234 } }));
  async function child(manager) {
    const { bind, narrow, ...config } = await scope({ ctx: { cwd, isProjectTrusted: () => true }, cwd, parentTools: [],
      parentPrompt: getCurrentSystemPrompt(parent), customTools: [], resetHistory: async () => {},
      job: { builtins: [], excludeTools: [], profile: { name: 'worker', prompt: '', promptMode: 'append', extensions: false } } });
    const session = await open({ ...config, model: second, sessionManager: manager });
    bind(session);
    narrow(session);
    return session;
  }
  const warm = await child(SessionManager.inMemory(cwd));
  check((await run(warm))[0], other);
  await warm.setModel(model);
  check((await run(warm))[0], normal.replace('20,000', '1,234'));
  const cold = await child(SessionManager.inMemory(cwd, undefined, warm.sessionManager.getEntries()));
  check((await run(cold))[0], other);
});
