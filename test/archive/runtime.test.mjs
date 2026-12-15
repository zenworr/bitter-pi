// Real Pi loader, saved loadout, tool pipeline and QuickJS. Only the model is scripted.
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { copyFile, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

test('saved memory_search loadout upgrades; direct and Code Mode calls share the archive', async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), 'pi-global-test-'));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  // Set roots before Pi or any worker can resolve them. Node runs this file in its own process.
  for (const key of Object.keys(process.env)) if (key !== 'PATH') delete process.env[key];
  Object.assign(process.env, {
    HOME: cwd,
    TMPDIR: cwd,
    XDG_CACHE_HOME: join(cwd, 'cache'),
    XDG_DATA_HOME: join(cwd, 'data'),
  });
  const { createAssistantMessageEventStream } = await import('@earendil-works/pi-ai');
  const { getBuiltinModel } = await import('@earendil-works/pi-ai/providers/all');
  const {
    createAgentSession,
    createCodemodeExtension,
    DefaultResourceLoader,
    ModelRuntime,
    SessionManager,
    SettingsManager,
  } = await import('@earendil-works/pi-coding-agent');
  const model = getBuiltinModel('openai-codex', 'gpt-6-luna');
  const modelRuntime = await ModelRuntime.create({
    authPath: join(cwd, 'empty'),
    modelsPath: null,
    modelsStorePath: join(cwd, 'catalog'),
    refreshOnCreate: false,
  });
  modelRuntime.hasConfiguredAuth = () => true;
  modelRuntime.checkAuth = async () => ({ type: 'api_key' });
  modelRuntime.getAuth = async () => ({ auth: { apiKey: 'offline' } });
  const calls = [];
  let seq = 0;
  modelRuntime.streamSimple = (_model, ctx) => {
    const stream = createAssistantMessageEventStream();
    const step = calls.shift();
    const call = typeof step === 'function' ? step(ctx.messages.at(-1)) : step;
    const message = {
      role: 'assistant',
      api: model.api,
      provider: model.provider,
      model: model.id,
      timestamp: Date.now(),
      stopReason: call ? 'toolUse' : 'stop',
      content: [call ? { type: 'toolCall', id: `c${++seq}`, ...call } : { type: 'text', text: 'answer' }],
      usage: {
        input: 1,
        output: 1,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 2,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
    };
    stream.push({ type: 'start', partial: message });
    stream.push({ type: 'done', reason: message.stopReason, message });
    stream.end();
    return stream;
  };

  const name = 'global_history_file';
  const cache = join(process.env.XDG_CACHE_HOME, 'pi-global-memory');
  const saved = join(cwd, 'resume.jsonl');
  const original = SessionManager.create(cwd, join(cwd, '.pi/agent/sessions/project'));
  const legacy = (pi) =>
    pi.registerTool({
      name: 'memory_search',
      label: 'Old search',
      description: 'Old search',
      parameters: { type: 'object', properties: { query: { type: 'string' } } },
      execute: async () => ({ content: [{ type: 'text', text: 'old evidence' }] }),
    });

  async function run({ old = false, excluded = false, code = false } = {}, ...script) {
    const settingsManager = SettingsManager.inMemory({
      cacheWarming: 'off',
      compaction: { enabled: false },
      ...(code && { defaultTools: ['+codemode'] }),
      ...(excluded === 'legacy-setting' && { defaultTools: ['-memory_search'] }),
    });
    const resourceLoader = new DefaultResourceLoader({
      cwd,
      agentDir: cwd,
      settingsManager,
      noExtensions: true,
      noContextFiles: true,
      noSkills: true,
      noThemes: true,
      noPromptTemplates: true,
      additionalExtensionPaths: old ? [] : [join(import.meta.dirname, '../../extensions/archive.ts')],
      extensionFactories: old ? [legacy] : code ? [createCodemodeExtension({ models: false })] : [],
    });
    const argv = process.argv;
    const cli = excluded && excluded !== 'legacy-setting';
    if (cli) process.argv = [...argv.slice(0, 2), '--exclude-tools', excluded];
    try {
      await resourceLoader.reload();
    } finally {
      process.argv = argv;
    }
    assert.deepEqual(resourceLoader.getExtensions().errors, []);
    const { session } = await createAgentSession({
      cwd,
      agentDir: cwd,
      settingsManager,
      resourceLoader,
      model,
      modelRuntime,
      excludeTools: cli ? [excluded] : [],
      sessionManager: old ? original : code ? SessionManager.inMemory(cwd) : SessionManager.open(saved),
    });
    const errors = [],
      results = [];
    try {
      await session.bindExtensions({ mode: 'rpc', onError: (e) => errors.push(e.error) });
      for (const names of [session.getActiveToolNames(), session.getCallableToolNames()]) {
        assert.equal(names.includes('memory_search'), old);
        assert.equal(names.includes(name), !old && !excluded);
      }
      if (!code) assert.equal(existsSync(cache), false, 'archive created before first call');
      if (excluded) return;
      if (!old) {
        const { description } = session.getAllTools().find((tool) => tool.name === name);
        assert.match(description, /JSONL/i);
        assert.doesNotMatch(description, /\b(always|must|should|grep|rg|jq|python|node|hindsight)\b/i);
        assert.doesNotMatch(session.systemPrompt, /memory_search|old evidence|hindsight/i);
      }
      session.subscribe((e) => {
        if (e.type === 'tool_execution_end' && !e.parentToolCallId) results.push(e.result);
      });
      calls.push(...script);
      await session.prompt('question');
      assert.deepEqual(errors, []);
      assert.equal(results.length, script.length);
      if (results[0]?.structuredContent?.path)
        assert.equal(existsSync(results[0].structuredContent.path), false);
      return results;
    } finally {
      await session.extensionRunner.emit({ type: 'session_shutdown', reason: 'quit' });
      session.dispose();
    }
  }

  await run({ old: true }, { name: 'memory_search', arguments: { query: 'example' } });
  await copyFile(original.getSessionFile(), saved);
  await run({ excluded: name });
  await run({ excluded: 'memory_search' });
  await run({ excluded: 'legacy-setting' });
  const [direct, prose] = await run({}, { name, arguments: {} }, (result) => ({
    name: 'read',
    arguments: { path: JSON.parse(result.content[0].text).path },
  }));
  assert.deepEqual(JSON.parse(direct.content[0].text), direct.structuredContent);
  assert.equal(direct.structuredContent.count, 2);
  const rows = prose.content[0].text.trim().split('\n').map(JSON.parse);
  assert.deepEqual(
    rows.map((r) => [r.source, r.role, r.text]),
    [
      ['pi', 'user', 'question'],
      ['pi', 'assistant', 'answer'],
    ],
  );
  assert.ok(rows[0].session && rows[0].session === rows[1].session);

  // Read the detailed file on a later model turn in the same run, not just inside its creating script.
  const script = (code) => ({ name: 'codemode', arguments: { code } });
  const [detail, read] = await run(
    { code: true },
    script(`const file = await tools.global_history_file({session:${JSON.stringify(rows[0].session)}});
      store('file', file.path); return file.count;`),
    script(`const path = load('file'); const data = await tools.read({path});
      return {path, rows: data.trim().split('\\n').map(JSON.parse)};`),
  );
  for (const { content } of [detail, read]) {
    assert.match(content[0].text, /Script completed/, content.map((c) => c.text).join('\n'));
  }
  assert.equal(detail.content[1].text, '4');
  const full = JSON.parse(read.content[1].text);
  assert.ok(full.rows.every((r) => r.session === rows[0].session));
  assert.deepEqual(
    full.rows.map((r) => r.role),
    ['user', 'toolCall', 'toolResult', 'assistant'],
  );
  assert.deepEqual(full.rows[1].arguments, { query: 'example' });
  assert.equal(full.rows[2].text, 'old evidence');
  assert.equal(existsSync(full.path), false);
});
