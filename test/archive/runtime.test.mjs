// Real Pi loader, saved loadout, tool pipeline and QuickJS. Only the model is scripted.
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { copyFile, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

test('direct and Code Mode calls share the archive across sessions', async (t) => {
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
  const overloaded = Symbol('retryable provider error');
  const calls = [], exported = [];
  let seq = 0;
  modelRuntime.streamSimple = (_model, ctx) => {
    const stream = createAssistantMessageEventStream();
    const step = calls.shift();
    const failed = step === overloaded;
    const call = typeof step === 'function' ? step(ctx.messages.at(-1)) : failed ? undefined : step;
    const message = {
      role: 'assistant',
      api: model.api,
      provider: model.provider,
      model: model.id,
      timestamp: Date.now(),
      stopReason: failed ? 'error' : call ? 'toolUse' : 'stop',
      ...(failed && { errorMessage: '529 overloaded' }),
      content: failed ? [] : [call ? { type: 'toolCall', id: `c${++seq}`, ...call } : { type: 'text', text: 'answer' }],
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
    if (failed) stream.push({ type: 'error', reason: 'error', error: message });
    else stream.push({ type: 'done', reason: message.stopReason, message });
    stream.end();
    return stream;
  };

  const name = 'archive';
  const cache = join(process.env.XDG_CACHE_HOME, 'pi-global-memory');
  const saved = join(cwd, 'resume.jsonl');
  const original = SessionManager.create(cwd, join(cwd, '.pi/agent/sessions/project'));
  await writeFile(join(cwd, 'example.txt'), 'example output');

  async function run({ sessionManager = SessionManager.open(saved), excluded, code = false }, ...script) {
    const settingsManager = SettingsManager.inMemory({
      cacheWarming: 'off',
      compaction: { enabled: false },
      retry: { enabled: true, maxRetries: 1, baseDelayMs: 1 },
      ...(code && { defaultTools: ['+codemode'] }),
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
      additionalExtensionPaths: [join(import.meta.dirname, '../../extensions/archive.ts')],
      extensionFactories: [
        ...(code ? [createCodemodeExtension({ models: false })] : []),
        pi => {
          pi.events.on('bitter-pi:archive:exported', event => { exported.push(event); });
          pi.on('tool_execution_end', e => { if (e.toolName === name) exported.push(e.isError ? 'failed' : 'ended'); });
        },
      ],
    });
    await resourceLoader.reload();
    assert.deepEqual(resourceLoader.getExtensions().errors, []);
    const { session } = await createAgentSession({
      cwd,
      agentDir: cwd,
      settingsManager,
      resourceLoader,
      model,
      modelRuntime,
      excludeTools: excluded === 'exclude' ? [name] : [],
      tools: excluded === 'modifier' ? ['-archive'] : undefined,
      sessionManager,
    });
    const errors = [],
      results = [];
    try {
      await session.bindExtensions({ mode: 'rpc', onError: (e) => errors.push(e.error) });
      for (const names of [session.getActiveToolNames(), session.getCallableToolNames()])
        assert.equal(names.includes(name), !excluded);
      if (!code) assert.equal(existsSync(cache), false, 'archive created before first call');
      if (excluded) return;
      const { description, parameters } = session.getAllTools().find((tool) => tool.name === name);
      assert.match(description, /across projects.*user or assistant text.*session/i);
      assert.match(description, /row count.*read-only JSONL/i);
      assert.match(parameters.properties.session.description, /host:source:id.*original host.*tool calls.*results.*compaction/i);
      assert.match(description, /expires at run end/);
      assert.match(description, /Omits excluded and recognized subagent sessions/);
      assert.doesNotMatch(description, /\b(always|must|should|grep|rg|jq|python|node|hindsight)\b/i);
      assert.doesNotMatch(session.systemPrompt, /example output|hindsight/i);
      session.subscribe((e) => {
        if (e.type === 'tool_execution_end' && !e.parentToolCallId) results.push(e.result);
      });
      calls.push(...script);
      await session.prompt('question');
      assert.deepEqual(errors, []);
      assert.equal(results.length, script.filter(step => step !== overloaded).length);
      if (results[0]?.structuredContent?.path)
        assert.equal(existsSync(results[0].structuredContent.path), false);
      return results;
    } finally {
      await session.extensionRunner.emit({ type: 'session_shutdown', reason: 'quit' });
      session.dispose();
    }
  }

  await run({ sessionManager: original }, { name: 'read', arguments: { path: 'example.txt' } });
  await copyFile(original.getSessionFile(), saved);
  await run({ excluded: 'exclude' });
  await run({ excluded: 'modifier' });
  // An automatic retry ends the agent loop, but not the run that owns the export.
  const [direct, prose] = await run({}, { name, arguments: {} }, overloaded, (result) => ({
    name: 'read',
    arguments: { path: JSON.parse(result.content[0].text).path },
  }));
  // Metadata only: no path, archived session ID or text. Reported before the tool ends.
  const reader = exported[0].sessionId;
  assert.ok(reader);
  assert.deepEqual(exported.splice(0), [{ sessionId: reader, source: 'index', count: 2 }, 'ended']);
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
  const caller = SessionManager.inMemory(cwd);
  const [detail, read] = await run(
    { code: true, sessionManager: caller },
    script(`const file = await tools.archive({session:${JSON.stringify(rows[0].session)}});
      store('file', file.path); return file.count;`),
    script(`const path = load('file'); const data = await tools.read({path});
      return {path, rows: data.trim().split('\\n').map(JSON.parse)};`),
  );
  for (const { content } of [detail, read]) {
    assert.match(content[0].text, /Script completed/, content.map((c) => c.text).join('\n'));
  }
  assert.equal(detail.content[1].text, '4');
  assert.deepEqual(exported.splice(0), [{ sessionId: caller.getSessionId(), source: 'session', count: 4 }, 'ended']);
  await run({ code: true }, { name, arguments: { session: rows[0].session + '-missing' } });
  assert.deepEqual(exported.splice(0), ['failed'], 'a failed export emits nothing');
  const full = JSON.parse(read.content[1].text);
  assert.ok(full.rows.every((r) => r.session === rows[0].session));
  assert.deepEqual(
    full.rows.map((r) => r.role),
    ['user', 'toolCall', 'toolResult', 'assistant'],
  );
  assert.deepEqual(full.rows[1].arguments, { path: 'example.txt' });
  assert.equal(full.rows[2].text, 'example output');
  assert.equal(existsSync(full.path), false);
});
