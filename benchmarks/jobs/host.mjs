// One cell; offline.mjs installs fetch/socket guards before importing the SDK.
import '../offline.mjs';
import assert from 'node:assert/strict';
import { copyFileSync, existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { workers } from './workers.mjs';
import { programs } from './programs.mjs';

assert(process.permission && process.env.BENCH_CELL);
const cell = JSON.parse(process.env.BENCH_CELL);
const { HOME: home, PI_CODING_AGENT_DIR: agentDir } = process.env;
const sdk = await import('@earendil-works/pi-coding-agent');
const ai = await import('@earendil-works/pi-ai');
assert.equal(sdk.VERSION, '1.10.0');
sdk.initTheme('dark');
const modelRuntime = await sdk.ModelRuntime.create({ credentials: new ai.InMemoryCredentialStore(),
  modelsPath: null, refreshOnCreate: false });
const faux = ai.fauxProvider({ tokenSize: { min: 8, max: 8 } });
modelRuntime.registerNativeProvider(faux.provider);
const settings = { defaultTools: ['+codemode'], cacheWarming: 'off', retry: { enabled: false } };
const config = (file, value) => writeFileSync(join(agentDir, file), JSON.stringify(value));
config('settings.json', settings);
const log = join(home, 'mcp.jsonl');
if (cell.mcp) {
  writeFileSync(log, '');
  config('mcp.json', { mcpServers: { fixture: { command: process.execPath, args: [join(import.meta.dirname, 'thread.mjs'), log], exposure: 'codemode' } } });
}
if (cell.name !== 'bash') copyFileSync(join(import.meta.dirname, 'probe.mjs'), join(agentDir, 'extensions/probe.js'));
const probe = globalThis.jobsBench = { sleeps: 0 };
const roots = new Set(), failures = [];
async function open(maxConcurrent = 10) {
  config('subagents.json', { maxConcurrent, rememberAgents: false });
  const cwd = process.cwd();
  const settingsManager = sdk.SettingsManager.inMemory(settings);
  const names = cell.name === 'workers' ? ['agents'] : cell.name === 'mixed' ? ['agents', 'jobs'] : ['jobs'];
  const resourceLoader = new sdk.DefaultResourceLoader({ cwd, agentDir, settingsManager, noContextFiles: true,
    noSkills: true, noThemes: true, noPromptTemplates: true,
    additionalExtensionPaths: names.map(n => join(cell.baseline ? home : join(import.meta.dirname, '../..'), `extensions/${n}.ts`)),
    extensionFactories: [sdk.createCodemodeExtension(), ...(cell.mcp ? [sdk.createMcpExtension()] : [])] });
  await resourceLoader.reload();
  assert.deepEqual(resourceLoader.getExtensions().errors, []);
  const sessionManager = sdk.SessionManager.create(cwd, process.env.PI_CODING_AGENT_SESSION_DIR);
  sessionManager.appendMessage({ role: 'user', content: 'Dispatch tasks', timestamp: Date.now() });
  const { session } = await sdk.createAgentSession({ cwd, agentDir, settingsManager, sessionManager,
    resourceLoader, modelRuntime, model: faux.getModel() });
  const runner = session.extensionRunner;
  async function close() {
    if (!roots.delete(close)) return;
    await runner.emit({ type: 'session_shutdown', reason: 'quit' });
    session.dispose();
  }
  roots.add(close);
  await session.bindExtensions({ mode: 'rpc', onError: e => failures.push(e.error) });
  let serial = 0;
  async function tool(name, args) {
    const id = 'bench-' + ++serial;
    const r = await session.getToolDefinition(name).execute(id, args, undefined, undefined, runner.createToolContext(id));
    assert(!r.isError, ai.contentText(r.content));
    return r.structuredContent;
  }
  const launch = async args => (await tool('job_run', args)).id;
  async function finish(id, reason = 'exit') {
    const j = cell.baseline ? await tool('job_read', { id, waitSeconds: 120 })
      : (await tool('wait', { completionOf: id, timeout_ms: 120000 })).results[0];
    assert.equal(j.id, id);
    assert.equal(j.state, 'finished');
    assert.equal(j.reason, reason, JSON.stringify(j));
    assert.equal(j.exitCode, reason === 'exit' ? 0 : null);
    assert(!j.signal && !j.outputIncomplete && !j.error, JSON.stringify(j));
    return j;
  }
  async function running(id) {
    const j = (await tool('wait', { completionOf: id, timeout_ms: 0 })).results[0];
    assert.notEqual(j.state, 'finished', JSON.stringify(j));
  }
  return { session, close, tool, launch, finish, running };
}

function stats(values) {
  const sorted = values.toSorted((a, b) => a - b), n = sorted.length;
  return n ? { n, min: sorted[0], median: (sorted[(n - 1) >> 1] + sorted[n >> 1]) / 2,
    p95: sorted[Math.ceil(n * .95) - 1], max: sorted.at(-1) } : { n };
}
// Monotonic across the SDK and stdio fixture. CPU includes threads, not subprocesses.
const now = () => Number(process.hrtime.bigint()) / 1e6;
function meter() {
  const cpu = process.cpuUsage(), start = now(), lag = [];
  let due = start + 5;
  function tick() {
    const t = now();
    while (due <= t) { lag.push(t - due); due += 5; }
  }
  const timer = setInterval(tick, 5);
  return () => {
    clearInterval(timer); tick();
    const { user, system } = process.cpuUsage(cpu);
    return { wallMs: now() - start, cpuMs: (user + system) / 1000, lag5ms: stats(lag) };
  };
}
async function until(check, verify) {
  const end = now() + 10000;
  while (!check()) {
    await verify?.();
    assert(now() < end, `Timed out: ${check}`);
    await delay(10);
  }
}
const common = { ...cell, open, ai, faux, probe, log, now, stats, meter, until };
async function bash() {
  const { launch, finish } = await open();
  const ack = [], total = [];
  let cold;
  for (let i = 0; i <= (cell.smoke ? 2 : 51); i++) {
    const t = now(), id = await launch({ command: `printf bench-${i}` }), a = now();
    const j = await finish(id), end = now();
    assert.equal(j.output, `bench-${i}`);
    if (!i) cold = { ackMs: a - t, totalMs: end - t };
    else { ack.push(a - t); total.push(end - t); }
  }
  return { cold, ackMs: stats(ack), totalMs: stats(total) };
}
let row;
try {
  row = await (cell.name === 'bash' ? bash() : cell.mode ? workers(common) : programs(common));
} finally {
  for (const close of roots) await close();
}
assert.deepEqual(failures, []);
assert.equal(process.env.PI_CODEMODE_MAX_WORKERS, cell.limit ? String(cell.limit) : undefined);
if (!cell.mode) assert.equal(faux.state.callCount, 0);
assert(!row.files?.some(existsSync), 'Job log survived shutdown');
delete row.files;
console.log(JSON.stringify({ sdk: sdk.VERSION, fauxCalls: faux.state.callCount, ...row,
  processPeakMiB: process.resourceUsage().maxRSS / 1024 }));
