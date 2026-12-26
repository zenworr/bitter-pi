import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { fauxAssistantMessage, fauxProvider, fauxToolCall, getCurrentTools, InMemoryCredentialStore } from '@earendil-works/pi-ai';
import { createAgentSession, createCodemodeExtension, createToolSearchExtension, DefaultResourceLoader, initTheme,
  ModelRuntime, SessionManager, SettingsManager } from '@earendil-works/pi-coding-agent';

initTheme('dark');

async function open(t, { defaultTools, tools, factories = [] }) {
  const cwd = mkdtempSync(join(tmpdir(), 'bitter-store-'));
  t.after(() => rmSync(cwd, { force: true, recursive: true }));
  const errors = [];
  const settingsManager = SettingsManager.inMemory({ defaultTools, retry: { enabled: false } });
  const resourceLoader = new DefaultResourceLoader({
    cwd, agentDir: cwd, settingsManager, noExtensions: true, noSkills: true, noThemes: true, noContextFiles: true, noPromptTemplates: true,
    extensionFactories: [createCodemodeExtension({ mode: 'on' }), ...factories],
    additionalExtensionPaths: [resolve(import.meta.dirname, '../../extensions/store.ts')],
  });
  await resourceLoader.reload();
  assert.deepEqual(resourceLoader.getExtensions().errors, []);
  const modelRuntime = await ModelRuntime.create({ credentials: new InMemoryCredentialStore(), modelsPath: null, refreshOnCreate: false });
  const faux = fauxProvider({ tokensPerSecond: 100000 });
  modelRuntime.registerNativeProvider(faux.provider);
  const { session } = await createAgentSession({ cwd, agentDir: cwd, settingsManager, resourceLoader, tools,
    modelRuntime, model: faux.getModel(), sessionManager: SessionManager.inMemory(cwd) });
  t.after(async () => {
    await session.extensionRunner.emit({ type: 'session_shutdown', reason: 'quit' });
    session.dispose();
  });
  await session.bindExtensions({ onError: e => errors.push(e.error) });
  return { session, faux, errors };
}

test('extensions observe completed store listings without keys or values, once each across reloads', async t => {
  const log = [];
  const consumer = pi => {
    pi.events.on('bitter-pi:store:listed', data => { log.push(data); });
    pi.on('tool_execution_end', e => { if (e.toolName === 'store_keys') log.push('end'); });
  };
  const broken = pi => { pi.events.on('bitter-pi:store:listed', () => { throw Error('consumer failed'); }); };
  const { session, faux, errors } = await open(t, { defaultTools: ['+codemode'], factories: [broken, consumer] });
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

test('large direct listings fit in one reply and keep every row available through the run', async t => {
  const { session, faux } = await open(t, { tools: ['codemode', 'store_keys'] });
  const entries = Array.from({ length: 2500 }, (_, i) => [`key-${i}`, i]);
  session.sessionManager.appendCustomEntry('codemode-store', { set: Object.fromEntries(entries), delete: [] });
  let listing, rows, script;
  faux.setResponses([
    fauxAssistantMessage([fauxToolCall('store_keys', {})], { stopReason: 'toolUse' }),
    context => {
      listing = JSON.parse(context.messages.at(-1).content[0].text);
      if (listing.path) rows = readFileSync(listing.path, 'utf8').trimEnd().split('\n').map(JSON.parse);
      const code = 'const rows = await tools.store_keys(); return [rows.length, rows.at(-1).key]';
      return fauxAssistantMessage([fauxToolCall('codemode', { code })], { stopReason: 'toolUse' });
    },
    context => { script = context.messages.at(-1); return fauxAssistantMessage('ok'); },
  ]);
  await session.prompt('list');
  assert.equal(listing.count, entries.length);
  assert.deepEqual(rows, entries.map(([key, n]) => ({ key, chars: key.length + String(n).length })));
  assert.deepEqual(listing.preview, rows.slice(0, listing.preview.length));
  assert(listing.preview.length && Buffer.byteLength(JSON.stringify(listing)) < 1024);
  assert.equal(script.isError, false);
  assert.match(JSON.stringify(script.content), /2500.*key-2499/);
  assert(!existsSync(listing.path));
});

for (const [how, options] of [
  ['tool_search', { defaultTools: ['+codemode', '+tool_search'], factories: [createToolSearchExtension()] }],
  ['exact selection', { tools: ['codemode', 'store_keys'] }],
]) test(`a direct call after ${how} shows the model the rows`, async t => {
  const { session, faux } = await open(t, options);
  // Pi sends the model a direct result's content, not its structuredContent.
  async function call(name, args) {
    let declared, result;
    faux.setResponses([
      context => {
        declared = getCurrentTools(context.messages).map(tool => tool.name);
        return fauxAssistantMessage([fauxToolCall(name, args)], { stopReason: 'toolUse' });
      },
      context => {
        result = context.messages.findLast(m => m.role === 'toolResult');
        return fauxAssistantMessage('ok');
      },
    ]);
    await session.prompt('go');
    assert.equal(result.toolName, name);
    assert.equal(result.isError, false);
    return { declared, content: result.content };
  }
  if (how === 'tool_search') {
    const { declared } = await call('tool_search', { query: 'store_keys' });
    assert(!declared.includes('store_keys'));
  }
  const empty = await call('store_keys', {});
  assert(empty.declared.includes('store_keys'));
  assert.deepEqual(empty.content, [{ type: 'text', text: '[]' }]);
  await call('codemode', { code: "store('🔑', 'PRIVATE_VALUE'); store('n', 1)" });
  const { content } = await call('store_keys', {});
  assert.deepEqual(content, [{ type: 'text', text: '[{"key":"🔑","chars":17},{"key":"n","chars":2}]' }]);
});
