// node benchmarks/parallel.mjs [--smoke]   (Node 24, POSIX + bash)
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { sep } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { runCell, suite } from './offline.mjs';

const now = () => Number(process.hrtime.bigint()) / 1e6;
const warm = 2;

// One exec per job, no descendants. Respect backpressure and bound even orphaned output.
// Give the writer only project read access instead of inheriting the SDK's Node flags.
const command = String.raw`unset NODE_OPTIONS; exec "$NODE" --permission --allow-fs-read=. -e '
  const fs = require("node:fs");
  let seq = 0;
  function write() {
    if (!fs.existsSync(".git") || fs.existsSync("stop")) return;
    if (++seq > 8192) process.exit(1);
    const line = (seq + ":" + process.hrtime.bigint()).padEnd(8191, ".") + "\n";
    process.stdout.write(line, () => setTimeout(write, 4));
  }
  write();'`;

if (!process.permission) {
  const smoke = process.argv[2] === '--smoke';
  assert.equal(process.argv.length, smoke ? 3 : 2, 'expected only optional --smoke');
  const width = smoke ? 4 : 32;
  for (const loaded of smoke ? [false, true] : [false, true, true, false]) {
    const cell = [loaded ? width : 0, loaded ? (smoke ? 2 : 8) : 0, smoke ? 6 : 40];
    const row = runCell(import.meta.filename, cell, { maxConcurrent: width, shell: true });
    console.log(JSON.stringify(row, (_, v) => typeof v === 'number' ? +v.toFixed(3) : v));
  }
} else {
  const { HOME: home, PI_CODING_AGENT_DIR: agentDir } = process.env;
  const [agents, jobs, samples] = process.argv.slice(2).map(Number);
  console.log(JSON.stringify(await measure({ agents, jobs, samples, cwd: process.cwd(), agentDir, home })));
}

function stats(values) {
  const sorted = values.toSorted((a, b) => a - b), n = sorted.length;
  assert(n);
  return { n, median: (sorted[(n - 1) >> 1] + sorted[n >> 1]) / 2,
    p95: sorted[Math.ceil(n * 0.95) - 1], max: sorted.at(-1) };
}

// Score every 1 ms deadline, not just callbacks that survived a stall. Include the last
// delayed tick, but no deadlines after the last prompt or during result verification.
function heartbeat() {
  const lag = [], done = Promise.withResolvers(), start = now();
  let due = start + 1, end = Infinity;
  const timer = setInterval(() => {
    const t = now();
    while (due <= Math.min(t, end)) lag.push(t - due++);
    if (t >= end) { clearInterval(timer); done.resolve(); }
  }, 1);
  return async () => {
    end = now();
    await done.promise;
    return { windowMs: end - start, loopLagMs: stats(lag) };
  };
}

// hrtime uses the same monotonic clock across processes on POSIX. Count writes at
// the source, not when a stalled reader eventually handles a batch of pipe data.
function verifyOutput(j, windows, home) {
  assert(j.state === 'finished' && j.exitCode === 0 && j.reason === 'exit' && !j.outputIncomplete);
  assert(j.outputFile.startsWith(home + sep));
  const log = readFileSync(j.outputFile, 'utf8');
  assert.equal(log.length, j.bytes);
  assert(j.output && log.endsWith(j.truncated ? j.output + '\n' : j.output));
  assert.equal(j.bytes % 8192, 0);
  for (let p = 0; p < log.length; p += 8192) {
    const [, seq, stamp] = /^(\d+):(\d+)\.+\n$/.exec(log.slice(p, p + 8192));
    assert.equal(+seq, p / 8192 + 1);
    const t = Number(stamp) / 1e6;
    const w = windows.find(w => w.start <= t && t <= w.end);
    if (w) { w.writers.add(j.id); w.bytes += 8192; }
  }
}

async function measure({ agents, jobs, samples, cwd, agentDir, home }) {
  const { contentText, fauxProvider, fauxAssistantMessage: reply, fauxToolCall, InMemoryCredentialStore } =
    await import('@earendil-works/pi-ai');
  const { createAgentSession, DefaultResourceLoader, initTheme, ModelRuntime, SessionManager, SettingsManager,
    VERSION } = await import('@earendil-works/pi-coding-agent');
  assert.equal(VERSION, '1.10.0');
  initTheme('dark');
  const modelRuntime = await ModelRuntime.create({ credentials: new InMemoryCredentialStore(),
    modelsPath: null, refreshOnCreate: false });
  const faux = fauxProvider({ tokenSize: { min: 8, max: 8 } });
  modelRuntime.registerNativeProvider(faux.provider);
  const settingsManager = SettingsManager.inMemory({ cacheWarming: 'off', retry: { enabled: false } });
  const resourceLoader = new DefaultResourceLoader({ cwd, agentDir, settingsManager, noExtensions: true,
    noContextFiles: true, noSkills: true, noThemes: true, noPromptTemplates: true,
    additionalExtensionPaths: suite });
  await resourceLoader.reload();
  const { extensions, errors } = resourceLoader.getExtensions();
  assert.deepEqual(errors, []);
  assert.equal(extensions.length, suite.length);
  const sm = SessionManager.create(cwd, process.env.PI_CODING_AGENT_SESSION_DIR);
  const { session } = await createAgentSession({ cwd, agentDir, settingsManager, sessionManager: sm,
    resourceLoader, modelRuntime, model: faux.getModel() });
  const runner = session.extensionRunner, failures = [];
  let serial = 0;
  async function tool(name, args) {
    const id = 'bench-' + ++serial;
    const r = await session.getToolDefinition(name).execute(id, args, undefined, undefined,
      runner.createToolContext(id, undefined));
    assert(!r.isError, contentText(r.content));
    return r.structuredContent;
  }

  const rounds = warm + samples, windows = [];
  const waves = Array.from({ length: rounds + 1 }, () => ({ ready: Promise.withResolvers(),
    release: Promise.withResolvers(), seen: new Set() }));
  const fixture = i => `sample-${i}.txt`;
  for (let i = 0; i <= rounds; i++) writeFileSync(fixture(i), `evidence-${i}`);
  const read = i => reply(fauxToolCall('read', { path: fixture(i) }), { stopReason: 'toolUse' });
  let parentCalls = 0;
  const calls = rounds * 3 + agents * (rounds + 1);
  faux.setResponses(Array(calls).fill(async ({ messages }, opts, _, model) => {
    await opts.onPayload({ messages }, model);
    const last = messages.at(-1);
    if (opts.sessionId === session.sessionId) {
      const i = Math.floor(parentCalls / 3), step = parentCalls++ % 3;
      if (!step) return read(i);
      assert(last.role === 'toolResult' && !last.isError && last.toolName === 'read');
      assert.equal(contentText(last.content), `evidence-${step === 1 ? i : rounds}`);
      return step === 1 ? read(rounds) : reply(`verified-${i}`);
    }
    const i = messages.filter(m => m.role === 'toolResult').length;
    const wave = waves[i];
    assert(opts.sessionId && !wave.seen.has(opts.sessionId));
    if (i) {
      assert(last.role === 'toolResult' && !last.isError && last.toolName === 'read');
      assert.equal(contentText(last.content), `evidence-${i - 1}`);
    }
    wave.seen.add(opts.sessionId);
    if (wave.seen.size === agents) wave.ready.resolve();
    await wave.release.promise;
    return i < rounds ? read(i) : reply('done:' + contentText(messages.find(m => m.role === 'user').content));
  }));

  const watchdog = setTimeout(() => { throw Error(`Barrier stalled: ${waves.map(w => w.seen.size)}`); }, 90000);
  try {
    await session.bindExtensions({ mode: 'tui', uiContext: runner.getUIContext(), onError: e => failures.push(e) });
    const workers = await Promise.all(Array.from({ length: agents }, (_, i) => tool('agent_run', {
      prompt: `task-${i}`, description: `task-${i}`, subagent_type: 'general-purpose', notify: false,
    })));
    if (agents) await waves[0].ready.promise;
    const handles = await Promise.all(Array.from({ length: jobs }, () =>
      tool('job_run', { command, timeoutSeconds: 60 })));
    process.permission.drop?.('child');
    const status = async () => handles.length ? (await tool('wait', { completionOf: handles.map(j => j.id), timeout_ms: 0 })).results : [];
    while ((await status()).some(j => !j.bytes && j.state !== 'finished')) await delay(5);

    // Synchronize BETWEEN prompts only. Pi never waits on the barrier in the timed parent path.
    let before, stop;
    for (let i = 0; i < rounds; i++) {
      if (agents) await waves[i].ready.promise;
      if (i === warm) {
        before = await status();
        assert(before.every(j => j.state === 'running' && j.bytes > 0));
        stop = heartbeat();
      }
      waves[i].release.resolve();
      const start = now();
      await session.prompt(`Check sample ${i} against the reference.`);
      const end = now();
      if (i >= warm) windows.push({ start, end, reads: waves[i + 1].seen.size, writers: new Set(), bytes: 0 });
      assert.equal(session.getLastAssistantText(), `verified-${i}`);
    }
    const timing = await stop();
    const after = await status();
    assert(after.every((j, k) => j.state === 'running' && j.bytes > before[k].bytes));
    writeFileSync('stop', '');
    if (agents) await waves.at(-1).ready.promise;
    waves.at(-1).release.resolve();
    const results = agents ? (await tool('wait', { completionOf: workers.map(w => w.id) })).results : [];
    assert.equal(results.length, agents);
    assert.equal(faux.state.callCount, calls);
    const entries = sm.getEntries();
    const charges = entries.filter(e => e.type === 'usage' && e.kind === 'subagent');
    const tokens = results.map((r, i) => {
      assert.equal(r.id, workers[i].id);
      assert.equal(r.state, 'completed', r.error);
      assert.equal(r.result, `done:task-${i}`);
      assert.equal(r.toolUses, rounds);
      const record = entries.findLast(e => e.customType === 'subagents:record' && e.data.id === r.id).data;
      assert.equal(record.result, r.result);
      assert(record.sessionFile.startsWith(home + sep));
      const log = readFileSync(record.sessionFile, 'utf8').trim().split('\n').map(JSON.parse);
      const replies = log.filter(e => e.message?.role === 'assistant').map(e => e.message);
      assert.equal(replies.length, rounds + 1);
      assert.equal(contentText(replies.at(-1).content), r.result);
      assert(replies.every(m => m.provider === 'faux' && m.usage.totalTokens > 0));
      const total = replies.reduce((n, m) => n + m.usage.totalTokens, 0);
      assert.equal(r.usage.totalTokens, total);
      assert.equal(r.ownUsage.totalTokens, total);
      return total;
    });
    assert.deepEqual(charges.map(e => e.usage.totalTokens).sort(), tokens.sort());

    for (const { id } of handles) verifyOutput((await tool('wait', { completionOf: id, timeout_ms: 10000 })).results[0], windows, home);
    const inventory = await tool('processes', {});
    assert.equal(inventory.count, 1 + agents + jobs);
    assert(!readFileSync(inventory.path, 'utf8').includes('"state":"running"'));
    const busy = windows.filter(w => agents && w.writers.size === jobs && w.reads === agents);
    const fullOverlap = busy.length;
    if (agents) assert(fullOverlap >= samples / 2, `Full overlap on only ${fullOverlap}/${samples} parent prompts`);
    return { profile: agents ? 'suite-loaded' : 'suite-idle', sdk: VERSION, node: process.version, agents, jobs,
      warm, parentMs: stats(windows.map(w => w.end - w.start)), ...timing, fullOverlap, charges: charges.length,
      fullOverlapMs: agents ? stats(busy.map(w => w.end - w.start)) : undefined,
      childReadsInPrompts: windows.reduce((n, w) => n + w.reads, 0),
      jobBytesInPrompts: windows.reduce((n, w) => n + w.bytes, 0) };
  } finally {
    clearTimeout(watchdog);
    for (const wave of waves) wave.release.resolve();
    await runner.emit({ type: 'session_shutdown', reason: 'quit' });
    session.dispose();
    assert.deepEqual(failures, []);
  }
}
