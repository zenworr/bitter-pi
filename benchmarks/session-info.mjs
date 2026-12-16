// node --expose-gc benchmarks/session-info.mjs [--file /path/to/selected.jsonl]
// Only the named file is read. No prompts, network, user settings or real providers.
import assert from 'node:assert/strict';
import { createReadStream, mkdtempSync, rmSync } from 'node:fs';
import { Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';

const args = process.argv.slice(2);
assert(!args.length || (args.length === 2 && args[0] === '--file'));
assert(global.gc, 'Use --expose-gc to measure retained heap');
const cwd = mkdtempSync(join(tmpdir(), 'bitter-session-info-'));
Object.assign(process.env, { HOME: cwd, PI_CODING_AGENT_DIR: cwd, PI_OFFLINE: '1' });
globalThis.fetch = Socket.prototype.connect = () => { throw Error('Offline benchmark'); };
const { fauxProvider, InMemoryCredentialStore } = await import('@earendil-works/pi-ai');
const { createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager } = await import('@earendil-works/pi-coding-agent');
const now = () => performance.now();
const heap = () => process.memoryUsage().heapUsed / 1048576;
const median = values => values.sort((a, b) => a - b)[values.length >> 1];
const cases = [[10, 0, 0], [1000, 3, 10], [32000, 112, 430], [100000, 500, 2000], [1000000, 5000, 20000]];

function fixture(size, cuts, agents) {
  const timestamp = new Date().toISOString();
  const charge = { input: 5, output: 10, cacheRead: 200, cacheWrite: 0, totalTokens: 215,
    cost: { input: 0.0001, output: 0.001, cacheRead: 0.0002, cacheWrite: 0, total: 0.0013 } };
  const rows = [SessionManager.inMemory(cwd).getHeader()];
  let parentId = null, cut = 0, delegated = 0;
  for (let i = 1; i <= size; i++) {
    const id = i.toString(36);
    const entry = { id, parentId, timestamp };
    if (cut < cuts && i >= (cut + 1) * size / (cuts + 1)) {
      cut++;
      rows.push({ ...entry, type: 'compaction', summary: 'Synthetic summary', firstKeptEntryId: parentId, tokensBefore: 90000 });
    } else if (delegated < agents && i >= (delegated + 1) * size / (agents + 1)) {
      delegated++;
      rows.push({ ...entry, type: 'usage', provider: 'faux', model: 'faux-1', kind: 'subagent', usage: { ...charge } });
    } else {
      const message = i % 30 === 1 ? { role: 'user', content: 'Next', timestamp: Date.now() }
        : i % 2 ? { role: 'toolResult', toolName: 'read', toolCallId: id, isError: false, content: [], timestamp: Date.now() }
        : { role: 'assistant', provider: 'faux', model: 'faux-1', api: 'faux', stopReason: 'stop',
          timestamp: Date.now(), content: [{ type: 'text', text: 'ok' }], usage: { ...charge } };
      rows.push({ ...entry, type: 'message', message });
    }
    parentId = id;
  }
  assert.equal(cut, cuts);
  assert.equal(delegated, agents);
  return rows;
}

async function readOnly(file) {
  const rows = [];
  for await (const line of createInterface({ input: createReadStream(file), crlfDelay: Infinity })) {
    if (!line.trim()) continue;
    try { rows.push(JSON.parse(line)); }
    catch { throw Error('Invalid or incomplete session row. Retry with a stable JSONL file.'); }
  }
  return rows;
}

async function measure(rows, modelRuntime, model, expected) {
  const sm = SessionManager.inMemory(cwd, undefined, rows);
  const size = sm.getEntryCount();
  const settingsManager = SettingsManager.inMemory({ cacheWarming: 'off', retry: { enabled: false } });
  const resourceLoader = new DefaultResourceLoader({ cwd, agentDir: cwd, settingsManager,
    noExtensions: true, noSkills: true, noContextFiles: true, noThemes: true, noPromptTemplates: true,
    additionalExtensionPaths: [join(import.meta.dirname, '../extensions/session.ts')] });
  await resourceLoader.reload();
  assert.equal(resourceLoader.getExtensions().errors.length, 0);
  const { session } = await createAgentSession({ cwd, agentDir: cwd, resourceLoader, settingsManager,
    sessionManager: sm, modelRuntime, model });
  try {
    await session.bindExtensions({ mode: 'rpc' });
    const ctx = session.extensionRunner.createToolContext('measure', undefined);
    const tool = session.getToolDefinition('session_info');
    const info = () => tool.execute('measure', {}, undefined, undefined, ctx);
    global.gc();
    const initial = heap(), start = now();
    const result = await info();
    const firstMs = now() - start, heapDeltaMiB = heap() - initial;
    const bytes = Buffer.byteLength(result.content[0].text);
    assert(bytes < 2048);
    const cuts = result.structuredContent.compactions.count;
    if (expected) {
      assert.equal(cuts, expected[1]);
      assert.equal(result.structuredContent.usage.session.subagents?.input ?? 0, expected[2] * 5);
    }
    const context = [], snapshots = [];
    const rounds = size >= 1000000 ? 5 : size >= 100000 ? 9 : 21;
    // Alternate order to distribute GC and JIT effects. Measure the complete output,
    // and separately Pi's unavoidable context projection as a baseline.
    for (let i = 0; i < rounds; i++) {
      for (const baseline of [!!(i % 2), !(i % 2)]) {
        const t = now();
        if (baseline) ctx.getContextUsage();
        else await info();
        (baseline ? context : snapshots).push(now() - t);
      }
    }
    global.gc();
    const retainedMiB = heap() - initial;
    console.log(JSON.stringify({ size, cuts, bytes, rounds, firstMs, medianMs: median(snapshots), piContextMs: median(context),
      heapDeltaMiB, retainedMiB }, (_, v) => typeof v === 'number' ? +v.toFixed(3) : v));
  } finally { session.dispose(); }
}

try {
  const modelRuntime = await ModelRuntime.create({ credentials: new InMemoryCredentialStore(), modelsPath: null,
    modelsStorePath: join(cwd, 'catalog'), refreshOnCreate: false });
  const faux = fauxProvider();
  modelRuntime.registerNativeProvider(faux.provider);
  if (args.length) await measure(await readOnly(args[1]), modelRuntime, faux.getModel());
  else for (const spec of cases) {
    global.gc();
    await measure(fixture(...spec), modelRuntime, faux.getModel(), spec);
  }
} finally { rmSync(cwd, { force: true, recursive: true }); }
