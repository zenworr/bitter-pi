// node benchmarks/delegate.mjs [--scale | path/to/extensions/agents.ts]   (Node 24)
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { Server, Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve, sep } from 'node:path';
const now = () => performance.now();
const root = resolve(import.meta.dirname, '..');
const scale = process.argv[2] === '--scale';
const maxConcurrent = scale ? 256 : 10;
if (!process.permission) {
  assert(process.argv.length <= 3, 'expected at most one agents entry');
  const entry = realpathSync(!scale && process.argv[2] ? process.argv[2] : join(root, 'extensions/agents.ts'));
  const deps = join(root, 'node_modules');
  const home = mkdtempSync(join(realpathSync(tmpdir()), 'pi-delegate-'));
  try {
    const cwd = join(home, 'project'), agentDir = join(home, 'agent');
    mkdirSync(join(cwd, '.git'), { recursive: true });
    mkdirSync(agentDir);
    if (scale) writeFileSync(join(agentDir, 'subagents.json'), JSON.stringify({ maxConcurrent }));
    const dir = dirname(entry), pkg = basename(dir) === 'extensions' ? dirname(dir) : dir;
    const reads = [home, import.meta.filename, deps, realpathSync(deps), pkg];
    const run = spawnSync(process.execPath, ['--permission', `--allow-fs-write=${home}`,
      ...reads.map(p => `--allow-fs-read=${p}`), import.meta.filename, ...process.argv.slice(2)], {
      cwd, stdio: ['ignore', 'inherit', 'inherit'], timeout: scale ? 180000 : 60000, killSignal: 'SIGKILL',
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
  const deny = globalThis.fetch = Socket.prototype.connect = () => { blocked++; throw Error('offline'); };
  // Only the session inbox in a fresh directory directly inside this cell.
  const listen = Server.prototype.listen;
  Server.prototype.listen = function (path) {
    if (typeof path !== 'string' || !path.startsWith(home + '/') || !/^bp-[a-zA-Z0-9]{6}\/in$/.test(path.slice(home.length + 1)) ||
      realpathSync(dirname(path)) !== dirname(path)) deny();
    return listen.call(this, path);
  };
  const { contentText, fauxProvider, fauxAssistantMessage, fauxToolCall, InMemoryCredentialStore } = await import('@earendil-works/pi-ai');
  const { createAgentSession, DefaultResourceLoader, initTheme, ModelRuntime,
    SessionManager, SettingsManager, VERSION } = await import('@earendil-works/pi-coding-agent');
  initTheme('dark');
  const modelRuntime = await ModelRuntime.create({ credentials: new InMemoryCredentialStore(),
    modelsPath: null, refreshOnCreate: false });
  const faux = fauxProvider({ tokenSize: { min: 8, max: 8 } });
  modelRuntime.registerNativeProvider(faux.provider);
  const settingsManager = SettingsManager.inMemory({ cacheWarming: 'off', retry: { enabled: false } });
  const errors = [];
  const resourceLoader = new DefaultResourceLoader({ cwd, agentDir, settingsManager,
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

  const isCharge = e => e.type === 'usage' && e.kind === 'subagent';
  function transcript(entries, data) {
    const record = entries.findLast(e => e.customType === 'subagents:record' && e.data.id === data.id)?.data;
    assert.equal(record?.result, data.result);
    const file = record.sessionFile;
    assert(file.startsWith(home + sep));
    const messages = readFileSync(file, 'utf8').trim().split('\n').map(JSON.parse)
      .filter(e => e.message?.role === 'assistant').map(e => e.message);
    assert(messages.every(m => m.provider === 'faux'));
    assert.equal(contentText(messages.at(-1).content), data.result);
    const tokens = messages.reduce((sum, m) => sum + m.usage.totalTokens, 0);
    return { file, messages, tokens };
  }

  // No response can complete until every occupied slot reaches the model.
  async function batch(kind, width, previous) {
    const prompts = Array.from({ length: width }, () => 'task-' + String(++calls).padStart(3, '0'));
    const agent = session.getToolDefinition('agent_run');
    // An explicitly supplied historical entry may predate capacity or built-in receipts.
    const current = !process.argv[2] || scale;
    const capacity = current || !!agent.outputSchema?.properties.freeSlots;
    const selection = current || !!agent.outputSchema?.properties.builtins;
    const invocation = previous ? 2 : 1;
    const arrivals = new Map(), gate = Promise.withResolvers();
    const timeout = setTimeout(() => { throw Error(`Only ${arrivals.size}/${width} reached faux`); }, scale ? 60000 : 10000);
    faux.setResponses(prompts.map(() => async (ctx, _opts, _, model) => {
      const at = now();
      assert.equal(model.provider, 'faux');
      const history = ctx.messages.filter(m => m.role !== 'system').map(m => [m.role, contentText(m.content)]);
      const prompt = history.at(capacity ? -2 : -1)[1];
      assert(prompts.includes(prompt) && !arrivals.has(prompt));
      const expected = previous ? [...previous.history, ['assistant', previous.result]] : [];
      expected.push(['user', prompt]);
      if (capacity) {
        // The gate holds all initial slots. More than one may have freed by queued startup.
        const free = prompt === prompts[maxConcurrent] ? Number(/start, (\d+) of/.exec(history.at(-1)[1])?.[1])
          : Math.max(0, maxConcurrent - width);
        assert(free >= 0 && free < maxConcurrent);
        expected.push(['user', `[Pi] Depth 1. At invocation ${invocation} start, ${free} of ${maxConcurrent} shared slots were free. Nested launches do not queue.`]);
      }
      assert.deepEqual(history, expected);
      arrivals.set(prompt, { at, history });
      if (arrivals.size === Math.min(width, maxConcurrent)) gate.resolve();
      if (arrivals.size > maxConcurrent) {
        assert(sessionManager.getEntries().slice(before).some(isCharge),
          'Queued call reached faux before a slot finished');
      }
      await gate.promise;
      return fauxAssistantMessage('ok:' + prompt);
    }));
    const before = sessionManager.getEntryCount(), start = now();
    const pending = prompts.map(prompt => agent.execute(prompt, { prompt, description: prompt,
      subagent_type: 'general-purpose', notify: false, resume: previous?.id },
      undefined, undefined, runner.createToolContext(prompt, undefined)));
    const sync = now();
    const receipts = (await Promise.all(pending)).map(r => r.structuredContent);
    const launched = receipts.map(r => r.id);
    const { structuredContent: { results } } = await session.getToolDefinition('wait').execute('join', { completionOf: launched },
      undefined, undefined, runner.createToolContext('join'));
    const end = now(), times = Array.from(arrivals.values(), r => r.at), ready = Math.max(...times);
    if (capacity) receipts.forEach((r, i) => assert.deepEqual(r, {
      id: r.id, invocation, state: i < maxConcurrent ? 'running' : 'queued',
      freeSlots: Math.max(0, maxConcurrent - i - 1), slotLimit: maxConcurrent, depth: 1, maxDepth: null,
      ...(selection && { builtins: ['read', 'bash', 'edit', 'write'] }),
    }));
    clearTimeout(timeout);
    const entries = sessionManager.getEntries().slice(before);
    const records = entries.filter(e => e.customType === 'subagents:record').length;
    const row = { ms: end - start, sync: sync - start, firstFaux: Math.min(...times) - start,
      toFaux: ready - start, tail: end - ready, records, tokens: 0, resultTokens: 0 };
    if (kind) samples[kind].push(row);
    const verified = results.map((d, i) => {
      const prompt = prompts[i];
      assert.equal(d.state, 'completed', d.error);
      assert.equal(d.result, 'ok:' + prompt);
      assert(d.id && (previous ? previous.id === d.id : !ids.has(d.id)));
      ids.add(d.id);
      const { file, messages, tokens: expected } = transcript(entries, d);
      assert(previous ? previous.file === file : !files.has(file));
      files.add(file);
      assert.equal(messages.length, previous ? 2 : 1);
      const { usage } = messages.at(-1);
      assert(usage.totalTokens > usage.output && usage.output === 3 && usage.cost.total === 0);
      row.tokens += usage.totalTokens;
      row.resultTokens += d.usage.totalTokens;
      // Keep measuring even on an accounting regression; fail after printing the comparison.
      if (d.usage.totalTokens !== expected) mismatches.push({ prompt, expected, actual: d.usage.totalTokens });
      return { history: arrivals.get(prompt).history, file, id: d.id, result: d.result, usage };
    });
    const totals = rows => rows.map(e => e.usage.totalTokens).sort((a, b) => a - b);
    assert.deepEqual(totals(entries.filter(isCharge)), totals(verified));
    assert.equal(faux.state.callCount, calls);
    return verified[0];
  }
  // Fixed model, increasing turns: persistent charges should scale with invocations only.
  const metering = [];
  async function multiTurn(turns) {
    const before = sessionManager.getEntryCount();
    const answer = fauxAssistantMessage('done');
    faux.setResponses(Array.from({ length: turns }, (_, i) => i === turns - 1 ? answer
      : fauxAssistantMessage(fauxToolCall('read', { path: 'fixture.txt' }), { stopReason: 'toolUse' })));
    const receipt = await session.getToolDefinition('agent_run').execute('meter', {
      prompt: 'Read fixture', description: 'Read fixture', subagent_type: 'general-purpose', notify: false,
    }, undefined, undefined, runner.createToolContext('meter', undefined));
    const { structuredContent: { results: [result] } } = await session.getToolDefinition('wait').execute('collect',
      { completionOf: receipt.structuredContent.id }, undefined, undefined, runner.createToolContext('collect'));
    const entries = sessionManager.getEntries().slice(before);
    const charges = entries.filter(isCharge);
    assert(result.state === 'completed' && result.result === 'done');
    const { messages, tokens } = transcript(entries, result);
    assert.equal(messages.length, turns);
    assert.equal(charges.length, 1);
    assert.equal(charges[0].usage.totalTokens, tokens);
    assert.equal(result.usage.totalTokens, tokens);
    metering.push({ turns, charges: charges.length, entries: entries.length,
      parentBytes: entries.reduce((n, e) => n + Buffer.byteLength(JSON.stringify(e)) + 1, 0) });
  }
  try {
    await session.bindExtensions({ onError: e => errors.push(e) });
    if (scale) {
      for (let i = 0; i < 6; i++) await batch('concurrent', maxConcurrent);
    } else {
      for (let i = 0; i < 12; i++) {
        await batch('resume', 1, await batch('serial', 1));
        await batch('concurrent', 4);
      }
      await batch(null, maxConcurrent + 1);
      writeFileSync(join(cwd, 'fixture.txt'), 'Synthetic evidence');
      for (const turns of [1, 10, 100]) await multiTurn(turns);
    }
  } finally {
    await runner.emit({ type: 'session_shutdown', reason: 'quit' });
    session.dispose();
    assert.deepEqual(errors, []);
    assert.equal(blocked, 0);
  }
  const report = { entry, metering, sdk: VERSION, node: process.version, calls, children: ids.size, maxConcurrent, blocked,
    peakRssMiB: process.resourceUsage().maxRSS / 1024,
    loadMs, loadPlusFirstMs: loadMs + (samples.serial[0] ?? samples.concurrent[0]).ms, lifetimeMismatches: mismatches.length };
  for (const [kind, [first, ...warm]] of Object.entries(samples)) {
    if (!first) continue;
    const median = key => warm.map(r => r[key]).sort((a, b) => a - b)[Math.floor(warm.length / 2)];
    report[kind] = { n: warm.length, firstMs: first.ms, records: median('records'),
      ms: median('ms'), sync: median('sync'), firstFaux: median('firstFaux'),
      toFaux: median('toFaux'), tail: median('tail'), tokens: median('tokens'), resultTokens: median('resultTokens') };
  }
  console.log(JSON.stringify(report, (_, v) => typeof v === 'number' ? +v.toFixed(3) : v));
  assert.equal(mismatches.length, 0, 'Lifetime usage mismatch: ' + JSON.stringify(mismatches[0]));
}
