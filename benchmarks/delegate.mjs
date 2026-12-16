// node benchmarks/delegate.mjs [path/to/extensions/agents.ts]   (Node 24)
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { Server, Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve, sep } from 'node:path';
const now = () => performance.now();
const root = resolve(import.meta.dirname, '..');
if (!process.permission) {
  assert(process.argv.length <= 3, 'expected at most one agents entry');
  const entry = realpathSync(process.argv[2] ?? join(root, 'extensions/agents.ts'));
  const deps = join(root, 'node_modules');
  const home = mkdtempSync(join(realpathSync(tmpdir()), 'pi-delegate-'));
  try {
    const cwd = join(home, 'project'), agentDir = join(home, 'agent');
    mkdirSync(join(cwd, '.git'), { recursive: true });
    mkdirSync(agentDir);
    const dir = dirname(entry), pkg = basename(dir) === 'extensions' ? dirname(dir) : dir;
    const reads = [home, import.meta.filename, deps, realpathSync(deps), pkg];
    const run = spawnSync(process.execPath, ['--permission', `--allow-fs-write=${home}`,
      ...reads.map(p => `--allow-fs-read=${p}`), import.meta.filename], {
      cwd, stdio: ['ignore', 'inherit', 'inherit'], timeout: 60000, killSignal: 'SIGKILL',
      env: { HOME: home, TMPDIR: home, PI_CODING_AGENT_DIR: agentDir, PI_OFFLINE: '1',
        PI_CODING_AGENT_SESSION_DIR: join(home, 'sessions'), JITI_FS_CACHE: join(home, 'jiti'), ENTRY: entry },
    });
    if (run.error) throw run.error;
    process.exitCode = run.status ?? 1;
  } finally { rmSync(home, { recursive: true, force: true }); }
} else {
  const cwd = process.cwd();
  const { HOME: home, PI_CODING_AGENT_DIR: agentDir, ENTRY: entry } = process.env;
  assert(entry && cwd === join(home, 'project') && process.env.PI_OFFLINE === '1');
  let blocked = 0;
  globalThis.fetch = Socket.prototype.connect = Server.prototype.listen = () => { blocked++; throw Error('offline'); };
  const { contentText, fauxProvider, fauxAssistantMessage, fauxToolCall, InMemoryCredentialStore } = await import('@earendil-works/pi-ai');
  const { createAgentSession, createEventBus, DefaultResourceLoader, initTheme, ModelRuntime,
    SessionManager, SettingsManager, VERSION } = await import('@earendil-works/pi-coding-agent');
  assert.equal(VERSION, '1.10.0');
  initTheme('dark');
  const modelRuntime = await ModelRuntime.create({ credentials: new InMemoryCredentialStore(),
    modelsPath: null, refreshOnCreate: false });
  const faux = fauxProvider({ tokenSize: { min: 8, max: 8 } });
  modelRuntime.registerNativeProvider(faux.provider);
  const settingsManager = SettingsManager.inMemory({ cacheWarming: 'off', retry: { enabled: false } });
  const eventBus = createEventBus(), events = [], errors = [];
  for (const name of ['created', 'started', 'usage', 'completed', 'failed'])
    eventBus.on('subagents:' + name, data => events.push({ name, data, at: now() }));
  const resourceLoader = new DefaultResourceLoader({ cwd, agentDir, settingsManager, eventBus,
    noExtensions: true, noContextFiles: true, noSkills: true, noThemes: true, noPromptTemplates: true,
    additionalExtensionPaths: [entry] });
  const loadStart = now();
  await resourceLoader.reload();
  const loadMs = now() - loadStart;
  assert.deepEqual(resourceLoader.getExtensions().errors, []);
  const sessionManager = SessionManager.create(cwd, process.env.PI_CODING_AGENT_SESSION_DIR);
  sessionManager.appendMessage({ role: 'user', content: 'Dispatch tasks', timestamp: Date.now() });
  const { session } = await createAgentSession({ cwd, agentDir, settingsManager, sessionManager,
    resourceLoader, modelRuntime, model: faux.getModel() });
  const runner = session.extensionRunner, ids = new Set(), files = new Set();
  const samples = { serial: [], resume: [], concurrent: [] }, mismatches = [];
  let calls = 0;

  // Simultaneous foreground calls must all reach the provider before any can finish.
  async function batch(kind, width, previous) {
    const prompts = Array.from({ length: width }, () => 'task-' + String(++calls).padStart(3, '0'));
    const arrivals = new Map(), gate = Promise.withResolvers();
    const timeout = setTimeout(() => { throw Error(`Only ${arrivals.size}/${width} reached faux`); }, 10000);
    faux.setResponses(prompts.map(() => async (ctx, _opts, _, model) => {
      const at = now();
      assert.equal(model.provider, 'faux');
      const history = ctx.messages.filter(m => m.role !== 'system').map(m => contentText(m.content));
      const prompt = history.at(-1);
      assert(prompts.includes(prompt) && !arrivals.has(prompt));
      assert.deepEqual(history, previous ? [previous.prompt, previous.result, prompt] : [prompt]);
      arrivals.set(prompt, at);
      if (arrivals.size === width) gate.resolve();
      await gate.promise;
      return fauxAssistantMessage('ok:' + prompt);
    }));
    const agent = session.getToolDefinition('Agent');
    const before = sessionManager.getEntryCount(), cursor = events.length, start = now();
    const pending = prompts.map(prompt => agent.execute(prompt, { prompt, description: prompt,
      subagent_type: 'general-purpose', run_in_background: false, resume: previous?.id },
      undefined, undefined, runner.createToolContext(prompt, undefined)));
    const sync = now();
    const results = await Promise.all(pending);
    const end = now(), ready = Math.max(...arrivals.values());
    clearTimeout(timeout);
    const seen = events.slice(cursor), started = seen.findLast(e => e.name === 'started');
    const records = sessionManager.getEntries().slice(before).filter(e => e.customType === 'subagents:record');
    const row = { ms: end - start, sync: sync - start, firstFaux: Math.min(...arrivals.values()) - start,
      toFaux: ready - start, tail: end - ready, records: records.length, tokens: 0, resultTokens: 0 };
    row.lastStarted = started ? started.at - start : null;
    samples[kind].push(row);
    const verified = results.map(({ structuredContent: d, isError }, i) => {
      const prompt = prompts[i];
      assert(!isError && d.status === 'completed', d.error);
      assert.equal(d.result, 'ok:' + prompt);
      assert(d.id && (previous ? previous.id === d.id : !ids.has(d.id)));
      ids.add(d.id);
      assert.equal(records.findLast(e => e.data.id === d.id)?.data.result, d.result);
      const trace = seen.filter(e => e.data.id === d.id);
      const sequence = trace.map(e => e.name).join(' ');
      row.events ??= sequence;
      assert.equal(sequence, samples[kind][0].events);
      assert(sequence === 'created started usage completed' || sequence === (previous ? 'usage' : 'started usage completed'), sequence);
      const { usage } = trace.find(e => e.name === 'usage').data;
      const completed = trace.find(e => e.name === 'completed')?.data;
      const file = previous?.file ?? completed.sessionFile;
      assert(file.startsWith(home + sep) && (previous || !files.has(file)));
      files.add(file);
      const messages = readFileSync(file, 'utf8').trim().split('\n').map(JSON.parse).filter(e => e.message?.role === 'assistant');
      assert.equal(messages.length, previous ? 2 : 1);
      const last = messages.at(-1).message;
      assert.equal(last.provider, 'faux');
      assert.equal(contentText(last.content), d.result);
      assert.deepEqual(usage, last.usage);
      assert(usage.totalTokens > usage.output && usage.output === 3 && usage.cost.total === 0);
      row.tokens += usage.totalTokens;
      row.resultTokens += d.usage.totalTokens;
      if (completed) {
        assert.equal(completed.result, d.result);
        assert.deepEqual(completed.usage, d.usage);
      }
      // Keep measuring even on an accounting regression; fail after printing the comparison.
      const expected = messages.reduce((sum, e) => sum + e.message.usage.totalTokens, 0);
      if (d.usage.totalTokens !== expected) mismatches.push({ prompt, expected, actual: d.usage.totalTokens });
      return { prompt, file, id: d.id, result: d.result };
    });
    assert(seen.every(e => verified.some(v => v.id === e.data.id)));
    assert.equal(faux.state.callCount, calls);
    return verified[0];
  }
  // Fixed model, increasing turns: persistent charges should scale with invocations only.
  const metering = [];
  async function multiTurn(turns) {
    const before = sessionManager.getEntryCount();
    const start = events.length;
    const answer = fauxAssistantMessage('done');
    faux.setResponses(Array.from({ length: turns }, (_, i) => i === turns - 1 ? answer
      : fauxAssistantMessage(fauxToolCall('read', { path: 'fixture.txt' }), { stopReason: 'toolUse' })));
    const result = await session.getToolDefinition('Agent').execute('meter', {
      prompt: 'Read fixture', description: 'Read fixture', subagent_type: 'general-purpose', run_in_background: false,
    }, undefined, undefined, runner.createToolContext('meter', undefined));
    const entries = sessionManager.getEntries().slice(before);
    const charges = entries.filter(e => e.type === 'usage' && e.kind === 'subagent');
    const live = events.slice(start).filter(e => e.name === 'usage');
    assert(!result.isError && result.structuredContent.result === 'done');
    assert.equal(live.length, turns);
    assert.equal(charges.length, 1);
    assert.equal(charges[0].usage.totalTokens, live.reduce((n, e) => n + e.data.usage.totalTokens, 0));
    metering.push({ turns, charges: charges.length, entries: entries.length,
      parentBytes: entries.reduce((n, e) => n + Buffer.byteLength(JSON.stringify(e)) + 1, 0) });
  }
  try {
    await session.bindExtensions({ onError: e => errors.push(e) });
    for (let i = 0; i < 12; i++) {
      await batch('resume', 1, await batch('serial', 1));
      await batch('concurrent', 4);
    }
    if (entry === join(root, 'extensions/agents.ts')) {
      writeFileSync(join(cwd, 'fixture.txt'), 'Synthetic evidence');
      for (const turns of [1, 10, 100]) await multiTurn(turns);
    }
  } finally {
    await runner.emit({ type: 'session_shutdown', reason: 'quit' });
    session.dispose();
    assert.deepEqual(errors, []);
    assert.equal(blocked, 0);
  }
  const report = { entry, metering, sdk: VERSION, node: process.version, calls, children: ids.size, blocked,
    loadMs, loadPlusFirstMs: loadMs + samples.serial[0].ms, lifetimeMismatches: mismatches.length };
  for (const [kind, [first, ...warm]] of Object.entries(samples)) {
    const median = key => warm.map(r => r[key]).sort((a, b) => a - b)[Math.floor(warm.length / 2)];
    report[kind] = { n: warm.length, firstMs: first.ms, events: first.events, records: median('records'),
      ms: median('ms'), sync: median('sync'), lastStarted: median('lastStarted'), firstFaux: median('firstFaux'),
      toFaux: median('toFaux'), tail: median('tail'), tokens: median('tokens'), resultTokens: median('resultTokens') };
  }
  console.log(JSON.stringify(report, (_, v) => typeof v === 'number' ? +v.toFixed(3) : v));
  assert.equal(mismatches.length, 0, 'Lifetime usage mismatch: ' + JSON.stringify(mismatches[0]));
}
