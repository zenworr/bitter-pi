// Real tools, a scripted model and a persisted session. Only the new work is timed.
import assert from 'node:assert/strict';
import { closeSync, openSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { runCell, suite } from './offline.mjs';
import { setImmediate as tick } from 'node:timers/promises';

const now = () => performance.now();
const sizes = [1000, 10000, 100000];
const profiles = ['stock', 'bitter'];
const quick = process.argv[2] === '--smoke';
const rounds = quick ? 3 : 11;

function summarize(rows) {
  const turns = rows.flatMap(r => r.turns);
  const metric = key => {
    const v = turns.map(t => t[key]).sort((a, b) => a - b);
    return { median: (v[(v.length - 1) >> 1] + v[v.length >> 1]) / 2, p95: v[Math.ceil(v.length * .95) - 1] };
  };
  const { profile, size, logBytes, entries, scans } = rows[0];
  for (const r of rows) assert.equal(r.logBytes, logBytes);
  return { benchmark: 'work', profile, size, logBytes, entries,
    scansPerPass: Object.fromEntries(Object.keys(scans[0]).map(k => [k, scans.reduce((n, r) => n + r[k], 0)])), cuts: size / 100, samples: turns.length,
    wallMs: metric('wall'), parentCpuMs: metric('cpu'), worstTimerDelayMs: metric('gap'),
    processPeakMiB: Math.max(...rows.map(r => r.peakMiB)),
    passes: rows.map(({ turns, addedBytes, cutBytes, systemBytes, compactMs }) =>
      ({ addedBytes, cutBytes, systemBytes, compactMs, wallMs: turns.map(t => t.wall) })) };
}

// A small queue configuration and a checker that exercises the edited value and the other queues.
const queues = 192;
const config = limit => JSON.stringify(Array.from({ length: queues }, (_, i) => ({
  queue: 'queue-' + i, concurrency: i ? i % 12 + 1 : limit, retries: i % 4,
})), null, 2) + '\n';
const checker = `import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
const rules = JSON.parse(readFileSync('queues.json'));
assert.equal(rules[0].concurrency, Number(process.argv[2]));
assert.equal(new Set(rules.map(r => r.queue)).size, ${queues});
for (const r of rules) {
  assert(r.concurrency > 0 && r.concurrency <= 64 && r.retries >= 0);
  console.log(r.queue + ' ok: ' + r.concurrency);
}
`;

async function measure(profile, size) {
  const cwd = process.cwd(), { HOME: home, PI_CODING_AGENT_DIR: agentDir } = process.env;
  assert(profiles.includes(profile));
  const { fauxProvider, fauxAssistantMessage: reply, fauxThinking: think, fauxToolCall: call,
    contentText, InMemoryCredentialStore } = await import('@earendil-works/pi-ai');
  const { createAgentSession, createCodemodeExtension, DefaultResourceLoader, initTheme,
    ModelRuntime, SessionManager, SettingsManager, VERSION } = await import('@earendil-works/pi-coding-agent');
  assert.equal(VERSION, '1.11.0');
  initTheme('dark');
  writeFileSync('queues.json', config(16));
  writeFileSync('verify.mjs', checker);
  const file = join(home, 'session.jsonl');
  const use = (...calls) => reply([think('Check the queue settings and preserve the limits on all other queues.'), ...calls], { stopReason: 'toolUse' });
  const update = (old, value) => ({ path: 'queues.json', edits: [
    { oldText: '"concurrency": ' + old + ',', newText: '"concurrency": ' + value + ',' },
  ] });
  const code = { code: `const text = await tools.read({ path: 'queues.json' }); return JSON.parse(text)[0]` };

  // Generate history in chunks. Retain the last 40 exchanges, with actual tool arguments,
  // results and matching call IDs. Don't run the commands that make up the archived part.
  const fd = openSync(file, 'wx');
  let entries = 0, parentId = null, keep;
  const timestamp = new Date().toISOString();
  let buffer = JSON.stringify(SessionManager.inMemory(cwd).getHeader()) + '\n';
  function append(entry) {
    const id = (++entries).toString(36);
    buffer += JSON.stringify({ id, parentId, timestamp, ...entry }) + '\n';
    if (buffer.length >= 1048576) { writeFileSync(fd, buffer); buffer = ''; }
    return parentId = id;
  }
  const message = message => append({ type: 'message', message });
  const output = config(16);
  const cycle = [
    ['Review limits', 'read', { path: 'queues.json' }, output],
    ['Inspect queue 0', 'codemode', code, 'Script completed\n{"queue":"queue-0","concurrency":16,"retries":0}'],
    ['Raise the limit', 'edit', update(16, 24), 'Successfully replaced 1 block in queues.json.'],
    ['Run the checks', 'bash', { command: 'node verify.mjs 24' }, Array.from({ length: queues }, (_, i) => `queue-${i} ok: ${i ? i % 12 + 1 : 24}`).join('\n')],
    ['Restore the limit', 'edit', update(24, 16), 'Successfully replaced 1 block in queues.json.'],
  ];
  try {
    for (let i = 1; i <= size; i++) {
      const [prompt, name, args, text] = cycle[(i - 1) % cycle.length];
      const id = message({ role: 'user', content: `${prompt} for rollout ${Math.ceil(i / cycle.length)}.`, timestamp: Date.now() });
      if (i % 100 === 61) keep = id;
      const tool = call(name, args, { id: 'check-' + i });
      message(use(tool));
      message({ role: 'toolResult', toolName: name, toolCallId: tool.id, content: [{ type: 'text', text }], isError: false, timestamp: Date.now() });
      message(reply(prompt + ': done.'));
      if (i % 100 === 0) append({ type: 'compaction', summary: 'Rollout checks through exchange ' + i,
        firstKeptEntryId: keep, tokensBefore: 90000 });
    }
    writeFileSync(fd, buffer);
  } finally { closeSync(fd); }
  const logBytes = statSync(file).size;
  const modelRuntime = await ModelRuntime.create({ credentials: new InMemoryCredentialStore(), modelsPath: null, refreshOnCreate: false });
  const faux = fauxProvider({ tokenSize: { min: 8, max: 8 } });
  modelRuntime.registerNativeProvider(faux.provider);
  const settingsManager = SettingsManager.inMemory({ defaultTools: ['+codemode'], cacheWarming: 'off', retry: { enabled: false } });
  const paths = profile === 'stock' ? [] : suite;
  const resourceLoader = new DefaultResourceLoader({ cwd, agentDir, settingsManager, noExtensions: true,
    noSkills: true, noContextFiles: true, noPromptTemplates: true, noThemes: true,
    additionalExtensionPaths: paths, extensionFactories: [createCodemodeExtension()] });
  await resourceLoader.reload();
  assert.deepEqual(resourceLoader.getExtensions().errors, []);
  assert.equal(resourceLoader.getExtensions().extensions.length, paths.length + 1);
  const sm = SessionManager.open(file, home);
  assert.equal(sm.getEntryCount(), entries);
  const { session } = await createAgentSession({ cwd, agentDir, modelRuntime, model: faux.getModel(),
    sessionManager: sm, resourceLoader, settingsManager });
  // Count full-history operations on the main manager, including ones triggered by hooks.
  const scans = { getEntries: 0, getBranch: 0, buildSessionProjection: 0 };
  for (const key of Object.keys(scans)) {
    const fn = sm[key];
    sm[key] = function (...args) { scans[key]++; return fn.apply(this, args); };
  }
  const errors = [], turns = [], runner = session.extensionRunner;
  const results = new Map();
  session.subscribe(e => {
    if (e.type === 'tool_execution_end') {
      if (e.isError) errors.push(e.result);
      results.set(e.toolCallId, contentText(e.result.content));
    }
  });
  try {
    await session.bindExtensions({ mode: 'tui', uiContext: runner.getUIContext(), onError: e => errors.push(e) });
    assert.equal(session.messages.length, 161);
    assert.equal(session.getActiveToolNames().includes('history'), profile === 'bitter');
    let before, compactMs, cutBytes, systemBytes;
    const counts = [];
    for (let i = 0; i <= rounds; i++) {
      if (i === 1) before = statSync(file).size;
      if (i === Math.ceil(rounds / 2)) {
        // Pi may also request a summary of a partially retained turn.
        faux.setResponses([reply('Queue limits checked. Continue using verify.mjs for every change.'),
          reply('The current change passed validation. Keep the remaining queues unchanged.')]);
        const prior = statSync(file).size;
        const start = now();
        const cut = await session.compact();
        compactMs = now() - start;
        cutBytes = statSync(file).size - prior;
        const saved = sm.getLeafEntry();
        assert.equal(saved.type, 'compaction');
        systemBytes = Buffer.byteLength(JSON.stringify(saved.systemMessage));
        assert.match(cut.summary, /Queue limits checked/);
        assert(cut.tokensBefore > cut.estimatedTokensAfter);
      }
      const next = 17 + i;
      const calls = [call('read', { path: 'queues.json' }), call('read', { path: 'verify.mjs' }),
        call('edit', update(next - 1, next)), call('bash', { command: 'unset NODE_OPTIONS; exec "$NODE" --permission --allow-fs-read=. verify.mjs ' + next }), call('codemode', code)];
      const answer = `Queue 0 now allows ${next} workers. All ${queues} checks passed.`;
      const steps = [use(...calls.slice(0, 2)), use(calls[2]), use(...calls.slice(3)), reply(answer)];
      faux.setResponses(steps.map(step => async (ctx, opts, _, model) => {
        await opts.onPayload({ messages: ctx.messages }, model);
        return step;
      }));
      results.clear();
      for (const key of Object.keys(scans)) scans[key] = 0;
      const prior = faux.state.callCount, cpu = process.cpuUsage(), start = now();
      let last = start, gap = 0;
      const sample = () => { const t = now(); gap = Math.max(gap, t - last - 5); last = t; };
      const timer = setInterval(sample, 5);
      try { await session.prompt(`Set queue-0 concurrency to ${next}. Check the validator, run it and confirm the new value.`); }
      finally { clearInterval(timer); sample(); }
      const wall = now() - start, { user, system } = process.cpuUsage(cpu);
      await tick();
      assert.deepEqual(errors, []);
      assert.equal(session.getLastAssistantText(), answer);
      assert.equal(faux.state.callCount - prior, steps.length);
      for (const tool of calls) assert(results.has(tool.id), tool.name);
      assert.equal(results.get(calls[0].id).trim(), config(next - 1).trim());
      assert.equal(results.get(calls[1].id).trim(), checker.trim());
      const log = results.get(calls[3].id).trim().split('\n');
      assert.equal(log.length, queues);
      assert.equal(log[0], `queue-0 ok: ${next}`);
      assert.match(results.get(calls[4].id), new RegExp('"concurrency"\\s*:\\s*' + next));
      assert.equal(readFileSync('queues.json', 'utf8'), config(next));
      if (i) {
        counts.push({ ...scans });
        turns.push({ wall, cpu: (user + system) / 1000, gap });
      }
    }
    return { profile, size, logBytes, entries, scans: counts, turns, compactMs, cutBytes, systemBytes, addedBytes: statSync(file).size - before,
      peakMiB: process.resourceUsage().maxRSS / 1024 };
  } finally {
    await runner.emit({ type: 'session_shutdown', reason: 'quit' });
    session.dispose();
  }
}

const requested = quick ? 1000 : Number(process.argv[2]);
if (process.argv[2]) assert(sizes.includes(requested), 'Use --smoke or a supported session size');
if (process.permission) {
  console.log(JSON.stringify(await measure(process.argv[3], requested)));
} else {
  assert(process.argv.length <= 3);
  for (const size of requested ? [requested] : sizes) {
    const passes = (quick ? profiles : [...profiles, ...profiles.toReversed()]).map(p =>
      runCell(import.meta.filename, [quick ? '--smoke' : size, p], { shell: true, large: true }));
    assert(passes.every(r => r.logBytes === passes[0].logBytes));
    for (const row of passes) assert.deepEqual(row.scans, passes[0].scans);
    for (const p of profiles) console.log(JSON.stringify(summarize(passes.filter(r => r.profile === p)),
      (_, v) => typeof v === 'number' ? +v.toFixed(3) : v));
  }
}
