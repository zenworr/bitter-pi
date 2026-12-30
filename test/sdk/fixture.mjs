import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after } from 'node:test';
import {
  contentText, fauxAssistantMessage, fauxProvider, fauxToolCall as call, getCurrentSystemPrompt, getCurrentTools,
  InMemoryCredentialStore, InMemoryModelsStore,
} from '@earendil-works/pi-ai';
import {
  createAgentSessionFromServices, createAgentSessionRuntime, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager,
} from '@earendil-works/pi-coding-agent';

// One disposable home per test process, not one process or environment per root.
const home = mkdtempSync(join(tmpdir(), 'bp-'));
Object.assign(process.env, {
  HOME: home, PI_CODING_AGENT_DIR: join(home, 'pi'), PI_OFFLINE: '1',
  // Even a regression to terminal defaults must not contact the user's desktop or index their sessions.
  BITTER_COMPUTER_SOCKET: join(home, 'absent'), BITTER_BROWSER_SOCKET: join(home, 'absent'),
});
for (const key of ['PI_CODING_AGENT_SESSION_DIR', 'CLAUDE_CONFIG_DIR', 'CODEX_HOME', 'XDG_CACHE_HOME',
  'XDG_CONFIG_HOME', 'XDG_DATA_HOME']) delete process.env[key];
after(() => rmSync(home, { recursive: true, force: true, maxRetries: 3 }));
export const workspace = () => mkdtempSync(join(home, 'p-'));

// Source uses Pi's TypeScript loader. The installed consumer needs only normal Node imports.
const jiti = process.env.BITTER_PI_PACKED === '1' ? null : (await import('jiti')).createJiti(import.meta.url);
export const entry = name => jiti ? jiti.import(`../../extensions/${name}.ts`) : import(`bitter-pi/${name}`);
const { createAgents } = await entry('agents');
const { createJobs } = await entry('jobs');
const builtinNames = ['read', 'bash', 'edit', 'write', 'grep', 'find', 'ls', 'powershell'];

export { call };
export const launch = (subagent_type, extra) => ({ subagent_type, description: 'probe', prompt: 'task', notify: false, ...extra });
export function wait(receipt) {
  const { id } = JSON.parse(receipt);
  assert.ok(id, receipt);
  return call('wait', { completionOf: id, timeout_ms: 15000 });
}

// Route by the actual model request, not by turn order across concurrently running sessions.
export async function open(t, {
  cwd, agentDir = join(cwd, 'agent'), name = 'root', profiles = { leaf: {} }, skills, settings, piSettings,
  builtins = () => [], selected = [], extensions = [], childExtensions = extensions, excludeTools = [],
  sessionManager = SessionManager.inMemory(cwd), codemode = false, jobsFirst = false, uiContext, respond, grants,
}) {
  mkdirSync(agentDir, { recursive: true });
  const requests = [], events = [], errors = [];
  const modelRuntime = await ModelRuntime.create({
    credentials: new InMemoryCredentialStore(), modelsStore: new InMemoryModelsStore(),
    modelsPath: null, refreshOnCreate: false, allowModelNetwork: false,
  });
  let runtime, closing;
  async function dispose() {
    try { await runtime?.dispose(); }
    finally { await modelRuntime.dispose(); }
    assert.deepEqual(errors, []);
  }
  const close = () => closing ??= dispose();
  t.after(close);
  const fake = fauxProvider();
  modelRuntime.registerNativeProvider(fake.provider);
  await modelRuntime.setRuntimeApiKey('faux', 'test');
  await modelRuntime.refresh({ allowNetwork: false });
  fake.setResponses(Array(48).fill(async ({ messages }, options) => {
    const stage = getCurrentSystemPrompt(messages).match(/<active_agent name="([^"]+)"/)?.[1] ?? 'root';
    const tools = getCurrentTools(messages).map(t => t.name);
    const results = Object.fromEntries(messages.filter(m => m.role === 'toolResult').map(m => [m.toolName, contentText(m.content)]));
    const request = { stage, tools, results, messages };
    requests.push(request);
    try {
      const answer = await respond(request, options);
      if (answer?.role === 'assistant') return answer;
      return fauxAssistantMessage(answer, { stopReason: typeof answer === 'string' ? 'stop' : 'toolUse' });
    } catch (error) {
      // A scripted assertion must not disappear into a provider error inside a child.
      errors.push(error);
      throw error;
    }
  }));
  const inputs = {
    agentDir, modelRuntime, builtins, childExtensions, excludeTools, skills, ...grants,
    profiles: new Map(Object.entries(profiles).map(([name, p]) => [name, {
      name, description: name, prompt: name, inheritContext: false, ...p,
    }])),
    settings: { maxConcurrent: 3, maxSubagentDepth: 2, rememberAgents: false,
      reportUsage: false, ...settings },
  };
  runtime = await createAgentSessionRuntime(async target => {
    const settingsManager = SettingsManager.inMemory({
      cacheWarming: 'off', compaction: { enabled: false }, retry: { enabled: false }, ...piSettings,
    });
    const controllers = [createAgents(inputs), createJobs(inputs)];
    const resourceLoader = new DefaultResourceLoader({
      cwd, agentDir, settingsManager, noExtensions: true, noSkills: true, noThemes: true,
      noPromptTemplates: true, noContextFiles: true, systemPrompt: name ?? undefined, appendSystemPrompt: [],
      extensionFactories: [...extensions, ...(jobsFirst ? controllers.reverse() : controllers), pi => {
        for (const type of ['agents:start', 'agents:end', 'jobs:start', 'jobs:end'])
          pi.events.on(`bitter-pi:${type}`, event => events.push({ type, ...event }));
      }],
    });
    await resourceLoader.reload();
    assert.deepEqual(resourceLoader.getExtensions().errors, []);
    const services = { cwd, agentDir, modelRuntime, settingsManager, resourceLoader, diagnostics: [] };
    const customTools = builtins(cwd).filter(tool => selected.includes(tool.name));
    assert.deepEqual(customTools.map(t => t.name).sort(), [...selected].sort());
    const result = await createAgentSessionFromServices({
      services, sessionManager: target.sessionManager, model: fake.getModel(), customTools,
      noTools: 'builtin', tools: codemode ? ['+codemode'] : undefined,
      excludeTools: [...excludeTools, ...builtinNames.filter(n => !selected.includes(n))],
    });
    return { ...result, services, diagnostics: [] };
  }, { cwd, agentDir, sessionManager });
  const { session } = runtime;
  await session.bindExtensions({
    uiContext, mode: uiContext ? 'rpc' : undefined,
    onError: e => errors.push(e.error), commandContextActions: { waitForIdle: () => session.waitForIdle() },
  });
  assert.deepEqual(errors, []);
  async function prompt(text = 'task') {
    await session.prompt(text, { expandPromptTemplates: false });
    await session.waitForIdle();
    assert.deepEqual(errors, []);
    const last = session.messages.at(-1);
    assert.equal(last?.stopReason, 'stop', last?.errorMessage);
    return session.getLastAssistantText();
  }
  return { session, prompt, close, events, requests };
}
