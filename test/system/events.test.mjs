import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fauxAssistantMessage, fauxProvider, getCurrentSystemPrompt, InMemoryCredentialStore } from '@earendil-works/pi-ai';
import { createAgentSession, createAgentSessionFromServices, createAgentSessionRuntime, createAgentSessionServices, DefaultResourceLoader, getDocsPath, initTheme, ModelRuntime, SessionManager,
  SettingsManager } from '@earendil-works/pi-coding-agent';
import system from '../../extensions/system.ts';

initTheme('dark');

async function open(t, enabled = true, { before, after } = {}) {
  const cwd = mkdtempSync(join(tmpdir(), 'bitter-policy-'));
  t.after(() => rmSync(cwd, { force: true, recursive: true }));
  const log = [];
  let events;
  const settingsManager = SettingsManager.inMemory();
  const resourceLoader = new DefaultResourceLoader({
    cwd, agentDir: cwd, settingsManager, noExtensions: true, noSkills: true, noThemes: true, noContextFiles: true, noPromptTemplates: true,
    appendSystemPrompt: ['PRIVATE_INSTRUCTION'],
    extensionFactories: [before, pi => {
      events = pi.events;
      pi.events.on('bitter-pi:system:prepared', data => { log.push(data); });
    }, enabled && system, after].filter(Boolean),
  });
  await resourceLoader.reload();
  assert.deepEqual(resourceLoader.getExtensions().errors, []);
  const modelRuntime = await ModelRuntime.create({ credentials: new InMemoryCredentialStore(), modelsPath: null, refreshOnCreate: false });
  const faux = fauxProvider({ tokensPerSecond: 100000 });
  modelRuntime.registerNativeProvider(faux.provider);
  const { session } = await createAgentSession({ cwd, agentDir: cwd, settingsManager, resourceLoader, modelRuntime, model: faux.getModel(),
    sessionManager: SessionManager.inMemory(cwd) });
  const errors = [];
  t.after(async () => {
    await session.extensionRunner.emit({ type: 'session_shutdown', reason: 'quit' });
    session.dispose();
    assert.deepEqual(errors, []);
  });
  await session.bindExtensions({ onError: e => errors.push(e.error) });
  async function run() {
    let sent;
    faux.setResponses([({ messages }) => {
      sent = getCurrentSystemPrompt(messages);
      log.push('request');
      return fauxAssistantMessage('ok');
    }]);
    await session.prompt('go');
    return sent;
  }
  return { session, log, run, query() {
    const replies = [];
    events.emit('bitter-pi:system:policy', policy => { replies.push(policy); });
    return replies; // Read without awaiting: replies are synchronous.
  }, emit: data => events.emit('bitter-pi:system:policy', data) };
}

test('extensions query the general policy once, synchronously and across reloads', async t => {
  const { session, query, emit } = await open(t, true);
  const [policy, ...duplicates] = query();
  assert.deepEqual(duplicates, []);
  assert.match(policy, /^You are a coding agent running inside Pi\./);
  assert(policy.includes(getDocsPath()));
  assert.doesNotMatch(policy, /PRIVATE_INSTRUCTION|<bitter_pi>/);
  for (const request of [undefined, null, {}, 'policy']) emit(request); // Malformed requests are ignored.
  await session.reload();
  assert.deepEqual(query(), [policy]);
  await session.extensionRunner.emit({ type: 'session_shutdown', reason: 'quit' });
  assert.deepEqual(query(), []);
});

test('a policy query has no reply when System is disabled', async t => {
  const { query } = await open(t, false);
  assert.deepEqual(query(), []);
});

test('prepared reports only changed decisions, before the request and again after reload', async t => {
  let custom;
  const { session, log, run } = await open(t, true, {
    before: pi => { pi.on('before_agent_start', ({ systemPromptOptions: o }) => { if (custom) o.customPrompt = custom; }); },
  });
  const sessionId = session.sessionManager.getSessionId();
  const apply = { sessionId, policy: 'apply' }, skip = { sessionId, policy: 'skip' };
  assert.deepEqual(log, []);
  assert.match(await run(), /^You are a coding agent/);
  await run();
  assert.deepEqual(log.splice(0), [apply, 'request', 'request']);
  custom = 'PRIVATE_PROMPT';
  assert.match(await run(), /^PRIVATE_PROMPT/);
  await run();
  assert.deepEqual(log.splice(0), [skip, 'request', 'request']);
  custom = undefined;
  await run();
  assert.deepEqual(log.splice(0), [apply, 'request']);
  await session.reload();
  assert.deepEqual(log, []);
  await run();
  assert.deepEqual(log, [apply, 'request']);
});

test('prepared does not render the prompt or claim that later handlers kept it', async t => {
  let reads = 0, atEvent, replace = false;
  const { log, run } = await open(t, true, { before: pi => {
    pi.on('before_agent_start', ({ systemPromptOptions: o }) => {
      const rules = o.promptGuidelines; // Every policy rendering reads the guidelines.
      Object.defineProperty(o, 'promptGuidelines', { configurable: true, enumerable: true, get() { reads++; return rules; } });
    });
    pi.events.on('bitter-pi:system:prepared', () => { atEvent = reads; });
  }, after: pi => { pi.on('before_agent_start', ({ systemPromptOptions: o }) => {
    if (replace) o.customPrompt = 'Later policy.';
  }); } });
  assert.match(await run(), /^You are a coding agent/);
  assert.equal(atEvent, 0);
  assert(reads > 0); // Proves the probe detects a rendering.
  replace = true;
  assert.match(await run(), /^Later policy\./);
  assert.deepEqual(log.map(e => e.policy ?? e), ['apply', 'request', 'request']); // No correction is sent.
});

test('prepared is silent when System is disabled', async t => {
  const { log, run } = await open(t, false);
  await run();
  assert.deepEqual(log, ['request']);
});

test('each replacement session reports its first decision under its own ID', async t => {
  const cwd = mkdtempSync(join(tmpdir(), 'bitter-policy-'));
  t.after(() => rmSync(cwd, { force: true, recursive: true }));
  const log = [];
  const modelRuntime = await ModelRuntime.create({ credentials: new InMemoryCredentialStore(), modelsPath: null, refreshOnCreate: false });
  const faux = fauxProvider({ tokensPerSecond: 100000 });
  modelRuntime.registerNativeProvider(faux.provider);
  const runtime = await createAgentSessionRuntime(async ({ cwd, agentDir, sessionManager, sessionStartEvent }) => {
    const services = await createAgentSessionServices({ cwd, agentDir, modelRuntime, settingsManager: SettingsManager.inMemory(),
      resourceLoaderOptions: { noExtensions: true, noSkills: true, noThemes: true, noContextFiles: true, noPromptTemplates: true,
        extensionFactories: [pi => { pi.events.on('bitter-pi:system:prepared', data => { log.push(data); }); }, system] } });
    const created = await createAgentSessionFromServices({ services, sessionManager, sessionStartEvent, model: faux.getModel() });
    return { ...created, services, diagnostics: services.diagnostics };
  }, { cwd, agentDir: cwd, sessionManager: SessionManager.create(cwd, join(cwd, 'sessions')) });
  t.after(() => runtime.dispose());
  async function check() {
    await runtime.session.bindExtensions({});
    assert.deepEqual(log, []);
    faux.setResponses([fauxAssistantMessage('ok'), fauxAssistantMessage('ok')]);
    await runtime.session.prompt('one');
    await runtime.session.prompt('two');
    const sessionId = runtime.session.sessionManager.getSessionId();
    assert.deepEqual(log.splice(0), [{ sessionId, policy: 'apply' }]);
    return sessionId;
  }
  const first = await check(), file = runtime.session.sessionFile;
  await runtime.newSession();
  assert.notEqual(await check(), first);
  await runtime.switchSession(file);
  assert.equal(await check(), first);
  await runtime.fork(runtime.session.sessionManager.getLeafId(), { position: 'at' });
  assert.notEqual(await check(), first);
});
