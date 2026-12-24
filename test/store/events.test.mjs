import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { fauxAssistantMessage, fauxProvider, fauxToolCall, InMemoryCredentialStore } from '@earendil-works/pi-ai';
import { createAgentSession, createCodemodeExtension, DefaultResourceLoader, initTheme, ModelRuntime,
  SessionManager, SettingsManager } from '@earendil-works/pi-coding-agent';

initTheme('dark');

test('extensions observe completed store listings without keys or values, once each across reloads', async t => {
  const cwd = mkdtempSync(join(tmpdir(), 'bitter-store-'));
  t.after(() => rmSync(cwd, { force: true, recursive: true }));
  const log = [], errors = [];
  const consumer = pi => {
    pi.events.on('bitter-pi:store:listed', data => { log.push(data); });
    pi.on('tool_execution_end', e => { if (e.toolName === 'store_keys') log.push('end'); });
  };
  const broken = pi => { pi.events.on('bitter-pi:store:listed', () => { throw Error('consumer failed'); }); };
  const settingsManager = SettingsManager.inMemory({ defaultTools: ['+codemode'], retry: { enabled: false } });
  const resourceLoader = new DefaultResourceLoader({
    cwd, agentDir: cwd, settingsManager, noExtensions: true, noSkills: true, noThemes: true, noContextFiles: true, noPromptTemplates: true,
    extensionFactories: [createCodemodeExtension({ mode: 'on' }), broken, consumer],
    additionalExtensionPaths: [resolve(import.meta.dirname, '../../extensions/store.ts')],
  });
  await resourceLoader.reload();
  assert.deepEqual(resourceLoader.getExtensions().errors, []);
  const modelRuntime = await ModelRuntime.create({ credentials: new InMemoryCredentialStore(), modelsPath: null, refreshOnCreate: false });
  const faux = fauxProvider({ tokensPerSecond: 100000 });
  modelRuntime.registerNativeProvider(faux.provider);
  const { session } = await createAgentSession({ cwd, agentDir: cwd, settingsManager, resourceLoader,
    modelRuntime, model: faux.getModel(), sessionManager: SessionManager.inMemory(cwd) });
  t.after(async () => {
    await session.extensionRunner.emit({ type: 'session_shutdown', reason: 'quit' });
    session.dispose();
  });
  await session.bindExtensions({ onError: e => errors.push(e.error) });
  const sessionId = session.sessionManager.getSessionId();
  async function run(code) {
    log.length = errors.length = 0;
    faux.setResponses([fauxAssistantMessage([fauxToolCall('codemode', { code })], { stopReason: 'toolUse' }), fauxAssistantMessage('ok')]);
    await session.prompt('go');
    return session.messages.findLast(m => m.role === 'toolResult');
  }

  // Store writes alone do not announce anything.
  assert.equal((await run("store('PRIVATE_KEY', 'PRIVATE_VALUE')")).isError, false);
  assert.deepEqual([log, errors], [[], []]);

  // The event precedes native completion, and a failing listener cannot fail the tool.
  const listed = await run("store('later', 1); return (await tools.store_keys()).map(e => e.key)");
  assert.equal(listed.isError, false);
  assert.match(JSON.stringify(listed.content), /PRIVATE_KEY/);
  assert.deepEqual(log, [{ sessionId, count: 1 }, 'end']); // Excludes this script's own write.
  assert.deepEqual(errors, ['consumer failed']);

  // Rejected calls never execute, so they emit nothing.
  await run('try { await tools.store_keys([]) } catch {}');
  assert.deepEqual(log.filter(e => e !== 'end'), []);

  await session.reload();
  assert.deepEqual(log.filter(e => e !== 'end'), []); // Reload does not replay listings.
  await run('await tools.store_keys()');
  assert.deepEqual(log, [{ sessionId, count: 2 }, 'end']);
});
