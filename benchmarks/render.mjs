// node benchmarks/render.mjs [--smoke]
// Fullscreen transcript only. No prompts, tool execution, editor, widgets or terminal I/O.
import assert from 'node:assert/strict';
import { runCell, suite } from './offline.mjs';
import { createHash } from 'node:crypto';
import { join } from 'node:path';

const smoke = process.argv.includes('--smoke');
const exchanges = smoke ? 8 : 80;
const rounds = smoke ? 2 : 20;
const timestamp = 1760000000000;

function tool(i, mixed) {
  const path = `src/cache/shard-${i}.ts`;
  const log = Array.from({ length: 20 + i % 13 }, (_, n) =>
    `ok ${n + 1} - shard ${i} preserves cache key ${n} after eviction`).join('\n');
  if (mixed && i % 4 === 2) {
    const id = `job_${String(i).padStart(8, '0')}-0000-4000-8000-000000000000`;
    const bytes = Buffer.byteLength(log);
    return ['wait', { completionOf: id }, JSON.stringify({ event: 'ready', results: [{ id, name: `Check shard ${i}`,
      kind: 'bash', state: 'finished', notice: 'off', startedAt: timestamp, completedAt: timestamp + 3500,
      durationMs: 3500, reason: 'exit', exitCode: 0, signal: null, bytes, output: log, outputIncomplete: false }] })];
  }
  if (mixed && i % 4 === 3) {
    const name = `reviewer-${i}`;
    const result = `Verified ${path}. The eviction order is stable across retries.`;
    return ['wait', { completionOf: name }, JSON.stringify({ event: 'ready', results: [{ id: name, name,
      kind: 'agent', state: 'completed', description: 'Review eviction', result }] })];
  }
  if (i % 2) return ['bash', { command: `node --test test/shard-${i}.test.js` }, log];
  return ['read', { path, offset: 1, limit: 16 }, Array.from({ length: 16 }, (_, n) =>
    `export const key${n} = makeCacheKey(${i}, 'partition-${n}');`).join('\n')];
}

function fixture(sm, mixed, { fauxAssistantMessage: reply, fauxToolCall }) {
  sm.appendMessage({ role: 'user', content: 'Discarded setup', timestamp });
  sm.appendMessage(reply('Created the fixtures.', { timestamp }));
  let keep;
  for (let i = 0; i < exchanges; i++) {
    const task = ['Review the key definitions', 'Run the retry tests', 'Check the eviction results', 'Summarize the findings'][i % 4];
    const id = sm.appendMessage({ role: 'user', content: `${task} for **shard ${i}**.`, timestamp });
    keep ??= id;
    const [name, args, text, details = {}] = tool(i, mixed);
    const call = fauxToolCall(name, args, { id: `call-${i}` });
    const thinking = `Trace the eviction path for shard ${i}. Compare the keys before and after the retry, including empty partitions.`;
    sm.appendMessage(reply([{ type: 'thinking', thinking }, call], { stopReason: 'toolUse', timestamp }));
    sm.appendMessage({ role: 'toolResult', toolCallId: call.id, toolName: name, content: [{ type: 'text', text }],
      details, isError: false, durationMs: 210 + i, timestamp });
    const report = [
      `The keys include the partition. Verify the order with:\n\n\`\`\`ts\nassert.deepEqual(cache.keys(${i}), expected);\n\`\`\``,
      `| Suite | Passed | Failed |\n| --- | ---: | ---: |\n| Retry | ${20 + i % 13} | 0 |`,
      '- **Stable** ordering across retries.\n- No stale entries in `cache.keys()`.',
      'The partition prefix prevents collisions. I would keep the eviction policy and add a regression test for an empty cache.',
    ][i % 4];
    sm.appendMessage(reply(`### Shard ${i} ✓\n\n${report}`, { timestamp }));
  }
  sm.appendCompaction('Prepared **cache fixtures**. Check each partition for stale keys.', keep, 98000);
}

function stats(times) {
  times.sort((a, b) => a - b);
  const n = times.length;
  return { frames: n, medianMs: (times[(n - 1) >> 1] + times[n >> 1]) / 2, p95Ms: times[Math.ceil(n * 0.95) - 1] };
}

function render(session, pi, { TuiAltScreen, stripTerminalSequences, visibleWidth }, custom) {
  // renderNow marks content dirty. Use the same protected paint hook as Pi's scheduled
  // viewport-only frames for scrolling, synchronously, without the 16 ms scheduler wait.
  class Headless extends TuiAltScreen {
    scrollFrame(delta) { this.scrollBy(delta); this.doRender(); }
  }
  let writes = 0;
  const terminal = { columns: 112, rows: 32, start() {}, stop() {}, hideCursor() {}, showCursor() {}, write() { writes++; } };
  const ui = new Headless(terminal);
  const [summary, ...messages] = session.messages;
  assert.equal(summary.role, 'compactionSummary');
  assert.equal(messages.length, exchanges * 4);
  // Ignore the wall clock on Pi's generated compaction entry.
  const input = JSON.stringify([{ ...summary, timestamp }, ...messages]);
  assert(!input.includes('Discarded setup'));
  const samples = {}, output = createHash('sha256');
  const runner = session.extensionRunner;
  const cards = { read: 0, bash: 0 };
  if (messages.some(m => m.toolName === 'wait')) Object.assign(cards, { wait: 0 });
  const resolveTool = name => runner.resolveToolRenderers(name, () => session.getToolDefinition(name));
  for (const name of Object.keys(cards)) {
    const spec = resolveTool(name);
    if (name === 'read' || name === 'bash' || custom) assert(spec?.renderResult && spec.renderCall, name);
    else assert.equal(spec, undefined);
  }
  function expand(expanded) {
    for (const child of ui.children) child.setExpanded?.(expanded);
    ui.renderNow();
  }
  function resize(narrow) {
    terminal.columns = narrow ? 72 : 112;
    terminal.rows = narrow ? 24 : 32;
    ui.renderNow();
  }
  const screen = () => ui.getScreenLines().join('\n');
  function frame(name, paint) {
    const before = writes;
    const start = performance.now();
    paint();
    const elapsed = performance.now() - start;
    assert.equal(writes, before + 1);
    (samples[name] ??= []).push(elapsed);
    const lines = ui.getScreenLines();
    assert.equal(lines.length, terminal.rows);
    assert(lines.every(line => visibleWidth(line) <= terminal.columns));
    output.update(lines.join('\n'));
  }
  function document() {
    const lines = ui.render(terminal.columns);
    assert.equal(lines.length, ui.viewportTop + terminal.rows);
    const raw = lines.join('\n');
    output.update(raw);
    return { lines: lines.length, text: stripTerminalSequences(raw) };
  }
  ui.start();
  try {
    const start = performance.now();
    ui.addChild(new pi.CompactionSummaryMessageComponent(summary));
    for (let i = 0; i < messages.length; i += 4) {
      const [user, request, result, reply] = messages.slice(i, i + 4);
      ui.addChild(new pi.UserMessageComponent(user.content));
      ui.addChild(new pi.AssistantMessageComponent(request));
      const call = request.content[1];
      const card = new pi.ToolExecutionComponent(call.name, call.id, call.arguments, {}, resolveTool(call.name), ui, process.cwd());
      card.updateResult(result);
      ui.addChild(card);
      cards[call.name]++;
      ui.addChild(new pi.AssistantMessageComponent(reply));
    }
    const buildMs = performance.now() - start;
    assert.deepEqual(cards, cards.wait ? {read: exchanges/4, bash: exchanges/4, wait: exchanges/2} : {read: exchanges/2, bash: exchanges/2});
    const first = performance.now();
    ui.renderNow();
    const firstFrameMs = performance.now() - first;
    const bottom = screen();
    const collapsed = document();
    assert.match(collapsed.text, /\[compaction\]/);
    assert.match(collapsed.text, /Trace the eviction path/);
    assert.match(collapsed.text, /assert\.deepEqual/);
    assert(!collapsed.text.includes('makeCacheKey'));
    if (cards.wait) {
      assert.equal(collapsed.text.includes('completionOf'), !custom);
      assert.equal(collapsed.text.includes('reviewer-3 · completed'), custom);
    }
    // One unmeasured pass through each state; verify full documents outside frame timers.
    expand(true);
    const expanded = document();
    assert(expanded.lines > collapsed.lines);
    assert.match(expanded.text, /makeCacheKey/);
    if (custom && cards.wait) {
      assert.match(expanded.text, /Check shard 2 · exit 0/);
      assert.match(expanded.text, /ok 22 - shard 2 preserves cache key 21 after eviction/);
      assert.match(expanded.text, /Verified src\/cache\/shard-3\.ts\. The eviction order is stable across retries\./);
      assert.doesNotMatch(expanded.text, /outputIncomplete/);
    }
    expand(false);
    assert.equal(document().text, collapsed.text);
    resize(true);
    const narrow = document();
    assert(narrow.lines > collapsed.lines);
    resize(false);
    ui.scrollFrame(-3); ui.scrollFrame(3);
    assert.equal(screen(), bottom);
    for (let i = 0; i < rounds * 2; i++) frame('cached', () => ui.renderNow());
    assert.equal(screen(), bottom);
    for (const delta of [-3, 3]) {
      for (let i = 0; i < rounds; i++) {
        const top = ui.viewportTop;
        frame('scroll', () => ui.scrollFrame(delta));
        assert.equal(ui.viewportTop, top + delta);
      }
      assert.equal(screen() === bottom, delta > 0);
    }
    for (let i = 0; i < rounds; i++) {
      frame('expand', () => expand(true));
      assert.equal(ui.viewportTop + terminal.rows, expanded.lines);
      frame('collapse', () => expand(false));
      assert.equal(screen(), bottom);
      frame('narrow', () => resize(true));
      assert.equal(ui.viewportTop + terminal.rows, narrow.lines);
      frame('wide', () => resize(false));
      assert.equal(screen(), bottom);
    }
    const stream = new pi.AssistantMessageComponent();
    ui.addChild(stream);
    let text = '### Verification\n';
    stream.updateContent({ content: [{ type: 'text', text }] }, true);
    ui.renderNow();
    for (let i = 0; i < rounds * 2; i++) {
      text += `\n- Shard **${i}** passed \`evict()\` — check ${i} complete.`;
      const message = { content: [{ type: 'text', text }] };
      frame('stream', () => { stream.updateContent(message, true); ui.renderNow(); });
      assert(stripTerminalSequences(screen()).includes(`check ${i} complete.`));
    }
    const inputHash = createHash('sha256').update(input).update(text).digest('hex');
    return { retainedMessages: messages.length, summaries: 1, retainedBytes: Buffer.byteLength(input), inputHash,
      cards, streamBytes: Buffer.byteLength(text), viewport: ['112x32', '72x24'],
      lines: { collapsed: collapsed.lines, expanded: expanded.lines, narrow: narrow.lines },
      outputHash: output.digest('hex'), buildMs, firstFrameMs,
      frames: Object.fromEntries(Object.entries(samples).map(([name, times]) => [name, stats(times)])) };
  } finally {
    ui.stop({ preserveScreen: true });
  }
}

async function measure(profile, workload) {
  const cwd = process.cwd();
  const { HOME: home, PI_CODING_AGENT_DIR: agentDir } = process.env;
  const ai = await import('@earendil-works/pi-ai');
  const pi = await import('@earendil-works/pi-coding-agent');
  const tui = await import('@earendil-works/pi-tui');
  assert.equal(pi.VERSION, '1.10.0');
  pi.initTheme('dark');
  const modelRuntime = await pi.ModelRuntime.create({ credentials: new ai.InMemoryCredentialStore(),
    modelsPath: null, refreshOnCreate: false });
  const faux = ai.fauxProvider();
  modelRuntime.registerNativeProvider(faux.provider);
  const paths = profile === 'suite' ? suite : [];
  const settingsManager = pi.SettingsManager.inMemory({ defaultTools: ['+codemode'], cacheWarming: 'off' });
  const resourceLoader = new pi.DefaultResourceLoader({ cwd, agentDir, settingsManager, noExtensions: true,
    noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
    additionalExtensionPaths: paths, extensionFactories: [pi.createCodemodeExtension()] });
  await resourceLoader.reload();
  const { extensions, errors } = resourceLoader.getExtensions();
  assert.deepEqual(errors, []);
  assert.equal(extensions.length, paths.length + 1);
  const sessionManager = pi.SessionManager.inMemory(cwd);
  fixture(sessionManager, workload === 'mixed', ai);
  const { session } = await pi.createAgentSession({ cwd, agentDir, modelRuntime, model: faux.getModel(),
    sessionManager, settingsManager, resourceLoader });
  const runner = session.extensionRunner, failures = [];
  try {
    await session.bindExtensions({ mode: 'tui', uiContext: runner.getUIContext(), onError: e => failures.push(e) });
    const custom = profile === 'suite';
    const comparison = workload === 'common' ? 'same Pi renderers (control)' : custom ? 'Bitter Pi cards' : 'Pi fallback for saved extension calls';
    return { profile, workload, comparison, bitterExtensions: paths.length, pi: pi.VERSION, node: process.version, smoke,
      ...render(session, pi, tui, custom) };
  } finally {
    await runner.emit({ type: 'session_shutdown', reason: 'quit' });
    session.dispose();
    assert.deepEqual(failures, []);
    assert.equal(faux.state.callCount, 0);
  }
}

if (process.permission) {
  console.log(JSON.stringify(await measure(...process.argv.slice(2))));
} else {
  assert.deepEqual(process.argv.slice(2), smoke ? ['--smoke'] : []);
  for (const workload of ['common', 'mixed']) {
    const order = ['stock', 'suite'];
    for (let pass = 1; pass <= (smoke ? 1 : 2); pass++) {
      const rows = order.map(p => runCell(import.meta.filename, [p, workload, ...process.argv.slice(2)]));
      assert.equal(rows[0].inputHash, rows[1].inputHash);
      assert.equal(rows[0].outputHash === rows[1].outputHash, workload === 'common');
      for (const row of rows) console.log(JSON.stringify({ pass, ...row },
        (_, v) => typeof v === 'number' ? Number(v.toFixed(4)) : v));
      order.reverse();
    }
  }
}
