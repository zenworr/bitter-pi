import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { fauxAssistantMessage as reply, fauxProvider, fauxToolCall as call, InMemoryCredentialStore } from '@earendil-works/pi-ai';
import { createAgentSession, createCodemodeExtension, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager } from '@earendil-works/pi-coding-agent';
import { listing } from './listing.mjs';

async function fixture(t) {
  const cwd = mkdtempSync(join(tmpdir(), 'process-lifetime-'));
  t.after(() => rmSync(cwd, { force: true, recursive: true }));
  const faux = fauxProvider();
  const modelRuntime = await ModelRuntime.create({ credentials: new InMemoryCredentialStore(), modelsPath: null,
    modelsStorePath: join(cwd, 'catalog'), refreshOnCreate: false });
  modelRuntime.registerNativeProvider(faux.provider);
  const settingsManager = SettingsManager.inMemory({ defaultTools: ['+codemode'], cacheWarming: 'off',
    retry: { enabled: true, maxRetries: 1, baseDelayMs: 1 } });
  const resourceLoader = new DefaultResourceLoader({ cwd, agentDir: cwd, settingsManager, noExtensions: true,
    noSkills: true, noThemes: true, noContextFiles: true, noPromptTemplates: true,
    extensionFactories: [createCodemodeExtension()], additionalExtensionPaths: [resolve(import.meta.dirname, '../../extensions/jobs.ts')] });
  await resourceLoader.reload();
  assert.deepEqual(resourceLoader.getExtensions().errors, []);
  const sm = SessionManager.inMemory(cwd);
  const { session } = await createAgentSession({ cwd, agentDir: cwd, modelRuntime, model: faux.getModel(),
    sessionManager: sm, settingsManager, resourceLoader });
  t.after(() => session.dispose());
  await session.bindExtensions({ mode: 'rpc' });
  const run = async (name, args = {}) => (await session.getToolDefinition(name).execute('sdk', args, undefined, undefined,
    session.extensionRunner.createToolContext('sdk'))).structuredContent;
  return { session, sm, faux, run };
}

for (const [scenario, first, failed] of [
  ['a nested test/1', call('codemode', { code: 'return await tools.processes()' }, { id: 'test' }), false],
  ['a missing tool', call('missing', {}, { id: 'test' }), true],
  ['an invalid read', call('read', {}, { id: 'test' }), true],
]) test(`after ${scenario}, direct job_run test/1 keeps its log on the request branch`, async t => {
  const { session, sm, faux, run } = await fixture(t);
  const base = sm.appendMessage(reply('earlier'));
  session.agent.toolExecution = 'sequential';
  faux.setResponses([reply([
    first,
    call('job_run', { code: 'return "retained"' }, { id: 'test/1' }),
  ], { stopReason: 'toolUse' }), reply('done')]);
  await session.prompt('test');
  const request = sm.getBranch().find(e => e.message?.stopReason === 'toolUse');
  const results = session.messages.filter(m => m.role === 'toolResult');
  assert.deepEqual(results.map(m => [m.toolCallId, m.isError]), [['test', failed], ['test/1', false]]);
  const { id } = JSON.parse(results[1].content[0].text);
  const [job] = (await run('wait', { completionOf: id })).results;
  assert.match(job.output, /retained/);
  const bytes = readFileSync(job.outputFile);
  await session.navigateTree(request.id);
  const retained = listing(await run('processes')).find(r => r.id === id);
  assert.deepEqual([retained?.outputFile, existsSync(job.outputFile)], [job.outputFile, true]);
  assert.deepEqual(readFileSync(job.outputFile), bytes);
  await session.navigateTree(base);
  assert(!existsSync(job.outputFile));
});

test('processes path survives transient agent_end and expires at settlement', async t => {
  const { session, faux } = await fixture(t);
  let path, visible;
  faux.setResponses([reply(call('processes', {}), { stopReason: 'toolUse' }), () => {
    path = JSON.parse(session.messages.at(-1).content[0].text).path;
    return reply('', { stopReason: 'error', errorMessage: '503 service unavailable' });
  }, () => {
    visible = existsSync(path) && listing({ path, count: 1 })[0].id;
    return reply('done');
  }]);
  await session.prompt('test');
  assert.equal(visible, session.sessionId);
  assert(!existsSync(path));
});
