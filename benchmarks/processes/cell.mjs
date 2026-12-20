import '../offline.mjs';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { setImmediate as tick, setTimeout as sleep } from 'node:timers/promises';
import pkg from '../../package.json' with { type: 'json' };

assert(process.permission && process.env.BENCH_CELL);
const { name, n, version, smoke, mode } = JSON.parse(process.env.BENCH_CELL);
const { HOME: home, PI_CODING_AGENT_DIR: agentDir } = process.env,
  cwd = process.cwd();
const {
  createAgentSession,
  createCodemodeExtension,
  DefaultResourceLoader,
  initTheme,
  ModelRuntime,
  SessionManager,
  SettingsManager,
  VERSION,
} = await import('@earendil-works/pi-coding-agent');
const {
  contentText,
  fauxProvider,
  fauxAssistantMessage: reply,
  fauxToolCall,
  getCurrentSystemPrompt,
  InMemoryCredentialStore,
} = await import('@earendil-works/pi-ai');
assert.equal(VERSION, '1.10.0');
initTheme('dark');
const now = () => performance.now(),
  MiB = 2 ** 20;
const stats = values => {
  const sorted = values.toSorted((a, b) => a - b),
    n = sorted.length;
  return n
    ? { n, median: (sorted[(n - 1) >> 1] + sorted[n >> 1]) / 2, p95: sorted[Math.ceil(n * 0.95) - 1], max: sorted[n - 1] }
    : { n };
};
const cpuMs = base => {
  const { user, system } = process.cpuUsage(base);
  return (user + system) / 1000;
};
const time = async (samples, fn) => {
  const t = now();
  const value = await fn();
  samples.push(now() - t);
  return value;
};
const until = async check => {
  const start = now();
  while (!(await check())) {
    assert(now() - start < 90000, `Barrier stalled: ${JSON.stringify(probe)}`);
    await sleep(10);
  }
};
function memory() {
  const { heapUsed, rss } = process.memoryUsage();
  const resources = process.getActiveResourcesInfo();
  const count = key => resources.filter(r => r === key).length;
  return {
    rssMiB: rss / MiB,
    heapMiB: heapUsed / MiB,
    availableMiB: process.availableMemory() / MiB,
    threads: +/^Threads:\s+(\d+)/m.exec(readFileSync('/proc/self/status', 'utf8'))[1],
    fds: readdirSync('/proc/self/fd').length,
    timers: count('Timeout'),
    children: count('ProcessWrap'),
    bytesWritten: +/^write_bytes:\s+(\d+)/m.exec(readFileSync('/proc/self/io', 'utf8'))[1],
  };
}
const startMemory = memory();
let minAvailable = startMemory.availableMiB,
  peakThreads = startMemory.threads;
const lag = [];
let last = now();
const heartbeat = setInterval(() => {
  const t = now();
  lag.push(Math.max(0, t - last - 5));
  last = t;
  if (lag.length % 20) return;
  const m = memory();
  minAvailable = Math.min(minAvailable, m.availableMiB);
  assert(minAvailable > 950, `Low memory: ${minAvailable} MiB available`);
  peakThreads = Math.max(peakThreads, m.threads);
}, 5).unref();
const watch = setTimeout(() => {
  throw Error('Process workload stalled');
}, 500000);
const probe = (globalThis.processProbe = { wait: 0, sleep: 0, read: 0, peak: 0 });
const config = {
  defaultTools: ['+codemode'],
  cacheWarming: 'off',
  retry: { enabled: false },
  compaction: { enabled: false },
};
writeFileSync(join(agentDir, 'settings.json'), JSON.stringify(config));
writeFileSync(
  join(agentDir, 'subagents.json'),
  JSON.stringify({ maxConcurrent: name === 'agents' ? n : 10, rememberAgents: name === 'resume' })
);
writeFileSync('fixture.txt', 'done');
if (name === 'agents' || name === 'javascript') {
  writeFileSync(
    join(agentDir, 'extensions/count.js'),
    `export default pi => {
    const p = globalThis.processProbe;
    pi.on('tool_call', ({toolName:k}) => {
      if(k === 'read') p.read++;
      if(k === 'sleep') p.sleep++;
      if(k === 'wait') p.peak = Math.max(p.peak, ++p.wait);
    });
    pi.on('tool_result', e => { if(e.toolName === 'wait') p.wait--; });
  }`
  );
}
const modern = version === pkg.version;
const path = modern ? resolve(import.meta.dirname, '../..') : home;
const extensions = version === 'stock' ? [] : pkg.pi.extensions.map(p => join(path, p));
const settingsManager = SettingsManager.inMemory(config);
const modelRuntime = await ModelRuntime.create({
  credentials: new InMemoryCredentialStore(),
  modelsPath: null,
  refreshOnCreate: false,
});
const faux = fauxProvider({ tokenSize: { min: 40, max: 40 } });
modelRuntime.registerNativeProvider(faux.provider);
const sm =
  name === 'resume' ? SessionManager.create(cwd, process.env.PI_CODING_AGENT_SESSION_DIR) : SessionManager.inMemory(cwd);
const user = content => ({ role: 'user', content, timestamp: Date.now() });
if (name === 'quiet') {
  let keep;
  for (let i = 0; i < n / 2; i++) {
    const id = sm.appendMessage(user(`Task ${i}`));
    if (i === n / 2 - 8) keep = id;
    sm.appendMessage(reply('S' + i));
  }
  sm.appendCompaction('Early work', keep, 90000);
} else {
  sm.appendMessage(user('Start'));
  sm.appendMessage(reply('Ready'));
}
if (name === 'retained') {
  for (let i = 0; i < n; i++)
    sm.appendCustomEntry('subagents:record', {
      id: `old-${i}`,
      type: 'general-purpose',
      description: `Review ${i}`,
      status: 'completed',
      handle: 'reader',
      startedAt: i + 1,
      completedAt: i + 2,
      result: `evidence-${i}`,
    });
}
const count = () => ({ getBranch: 0, getEntries: 0, buildSessionProjection: 0, previews: 0 });
let copies = count();
for (const method of ['getBranch', 'getEntries', 'buildSessionProjection']) {
  const original = SessionManager.prototype[method];
  SessionManager.prototype[method] = function (...args) {
    if (this === sm) copies[method]++;
    else if (method === 'buildSessionProjection' && name === 'quiet') copies.previews++;
    return original.apply(this, args);
  };
}
const loading = now();
const resourceLoader = new DefaultResourceLoader({
  cwd,
  agentDir,
  settingsManager,
  noExtensions: true,
  noSkills: true,
  noThemes: true,
  noPromptTemplates: true,
  noContextFiles: true,
  additionalExtensionPaths: extensions,
  extensionFactories: [createCodemodeExtension()],
});
await resourceLoader.reload();
assert.deepEqual(resourceLoader.getExtensions().errors, []);
const loaded = now();
const { session } = await createAgentSession({
  cwd,
  agentDir,
  resourceLoader,
  settingsManager,
  modelRuntime,
  model: faux.getModel(),
  sessionManager: sm,
});
const errors = [],
  runner = session.extensionRunner;
const bound = now();
await session.bindExtensions({ mode: 'rpc', onError: e => errors.push(e.error) });
const row = {
  sdk: VERSION,
  loadMs: loaded - loading,
  createMs: bound - loaded,
  bindMs: now() - bound,
  startupCopies: copies,
};
let serial = 0;
async function tool(name, args = {}, signal) {
  const id = 'probe-' + ++serial;
  const r = await session.getToolDefinition(name).execute(id, args, signal, undefined, runner.createToolContext(id, signal));
  assert(!r.isError, contentText(r.content));
  return r.structuredContent;
}
const wait = async (completionOf, timeout_ms) => (await tool('wait', { completionOf, timeout_ms })).results;
const send = (to, input) => tool('send', { to, input });
const stop = id => tool('stop', { id });
const launch = (task, extra) =>
  tool('agent_run', { subagent_type: 'general-purpose', prompt: task, description: task, notify: false, ...extra });
const job = async args => (await tool('job_run', args)).id;
const list = async () => {
  const { path, count } = await tool('processes');
  const rows = readFileSync(path, 'utf8').trimEnd().split('\n').map(JSON.parse);
  assert.equal(rows.length, count);
  return rows;
};
async function quiet() {
  const gate = Promise.withResolvers(),
    busy = Promise.withResolvers();
  faux.setResponses(
    Array(40).fill(async ({ messages }) => {
      if (getCurrentSystemPrompt(messages).includes('<active_agent ')) {
        busy.resolve();
        await gate.promise;
      }
      return reply('ok');
    })
  );
  for (const phase of ['idle', 'live']) {
    if (phase === 'live' && version !== 'stock') {
      await tool(modern ? 'agent_run' : 'agent', {
        subagent_type: 'general-purpose',
        prompt: 'hold',
        description: 'hold',
        ...(modern ? { notify: false } : { run_in_background: true }),
      });
      await busy.promise;
    }
    const ms = [],
      before = process.cpuUsage();
    await sleep(smoke ? 20 : 500);
    const idleCpuMs = cpuMs(before);
    copies = count();
    for (let i = 0; i < (smoke ? 3 : 9); i++) await time(ms, () => session.prompt('Sample'));
    row[phase] = { firstMs: ms.shift(), ms: stats(ms), idleCpuMs, copies };
  }
  gate.resolve();
}
async function retained() {
  const lookups = [],
    exports = [],
    dispatch = [],
    cancel = [];
  let bytes;
  copies = count();
  for (let i = 0; i < 100; i++) {
    const k = (i * 7887) % n;
    const [item] = await time(lookups, () => wait(`old-${k}`));
    assert.equal(item.result, `evidence-${k}`);
    assert.equal(item.name, 'reader');
    assert.equal(item.invocation, undefined);
  }
  for (let i = 0; i < 4; i++) {
    const file = await time(exports, () => tool('processes'));
    assert.equal(file.count, n + 1);
    bytes = statSync(file.path).size;
  }
  for (let i = 0; i < 12; i++) {
    const id = await time(dispatch, () => job({ command: 'exec cat', stdin: true }));
    const [item] = await time(cancel, async () => {
      await stop(id);
      return wait(id);
    });
    assert.equal(item.reason, 'cancelled');
  }
  row.hotCopies = { ...copies };
  assert.deepEqual(copies, count());
  Object.assign(row, {
    lookupMs: stats(lookups),
    exportMs: stats(exports),
    exportBytes: bytes,
    dispatchMs: stats(dispatch),
    cancelMs: stats(cancel),
  });
}
async function resume() {
  faux.setResponses(Array(n).fill(reply('done')));
  const ms = [];
  let id, created, tokens;
  for (let i = 0; i < n; i++) {
    const [r] = await time(ms, async () => {
      const accepted = await launch('check', { resume: id });
      id ??= accepted.id;
      assert.equal(accepted.id, id);
      assert.equal(accepted.invocation, i + 1);
      return wait(id);
    });
    created ??= r.createdAt;
    assert.equal(r.createdAt, created);
    assert.equal(r.state, 'completed', r.error);
    tokens = r.ownUsage.totalTokens;
  }
  const charges = sm.getEntries().filter(e => e.type === 'usage' && e.kind === 'subagent');
  assert.equal(charges.length, n);
  assert.equal(
    charges.reduce((a, e) => a + e.usage.totalTokens, 0),
    tokens
  );
  const records = (await list()).filter(r => r.id === id);
  assert.equal(records.length, 1);
  assert.equal(records[0].invocation, n);
  Object.assign(row, {
    firstMs: ms[0],
    earlyMs: stats(ms.slice(1, 101)),
    lateMs: stats(ms.slice(-100)),
    totalMs: stats(ms),
    charges: charges.length,
    parentBytes: statSync(sm.getSessionFile()).size,
  });
}
async function bash() {
  const dispatch = [],
    lookups = [],
    finish = [],
    logs = [];
  copies = count();
  const ids = await Promise.all(
    Array.from({ length: n }, (_, i) => time(dispatch, () => job({ command: `printf ok-${i}; exec cat`, stdin: true })))
  );
  await until(
    async () =>
      (await list()).filter(r => r.kind === 'bash' && r.state === 'running' && r.bytes > 0 && r.accepts === 'stdin')
        .length === n
  );
  row.blocked = memory();
  row.simultaneous = n;
  await Promise.all(ids.map(id => time(finish, () => send(id, null))));
  await until(async () => (await list()).filter(r => r.state === 'finished').length === n);
  if (n === 500 || smoke) {
    // Another owner adds its own burst before any targeted collection.
    const owner = await job({
      code: `for(let j=0;j<${n};j+=25) await Promise.all(Array.from({length:Math.min(25,${n}-j)},()=>tools.job_run({command:'printf other'})));return 'ok'`,
    });
    await until(async () => (await list()).filter(r => r.state === 'finished').length === 2 * n + 1);
    assert.equal((await list()).filter(r => r.parentId === owner).length, n);
    row.beforeFirstRead = 2 * n + 1;
  } else row.beforeFirstRead = n;
  for (const [i, id] of ids.entries()) {
    const [r] = await time(lookups, () => wait(id));
    assert.equal(r.output, 'ok-' + i);
    assert.equal(r.exitCode, 0);
    logs.push(r.outputFile);
  }
  row.hotCopies = { ...copies };
  assert.deepEqual(copies, count());
  Object.assign(row, {
    dispatchMs: stats(dispatch),
    eofMs: stats(finish),
    lookupMs: stats(lookups),
    logBytes: logs.reduce((sum, p) => sum + statSync(p).size, 0),
  });
  return logs;
}
async function agents() {
  const dispatch = [],
    delivery = [],
    received = [],
    sent = new Map();
  const root = sm.getSessionId();
  const condition = { messageFrom: root };
  const call =
    mode === 'direct'
      ? fauxToolCall('wait', condition)
      : fauxToolCall('codemode', { code: `return await tools.wait(${JSON.stringify(condition)})` });
  faux.setResponses(
    Array(2 * n).fill(({ messages }) => {
      const last = messages.at(-1);
      if (last.role === 'user') return reply(call, { stopReason: 'toolUse' });
      assert(
        last.role === 'toolResult' && !last.isError && contentText(last.content).includes('delivery-ok'),
        JSON.stringify(last).slice(0, 200)
      );
      const task = contentText(messages.find(m => m.role === 'user').content);
      received.push(now() - sent.get(task));
      return reply('confirmed');
    })
  );
  copies = count();
  const started = now();
  const receipts = await Promise.all(Array.from({ length: n }, (_, i) => time(dispatch, () => launch('listen-' + i))));
  await until(() => probe.wait === n);
  row.allWaitingMs = now() - started;
  row.blocked = memory();
  row.simultaneous = probe.peak;
  assert.equal(probe.peak, n);
  const pending = wait(receipts.map(r => r.id));
  await Promise.all(
    receipts.map(({ id }, i) =>
      time(delivery, () => {
        sent.set('listen-' + i, now());
        return send(id, 'delivery-ok');
      })
    )
  );
  const rows = await pending;
  assert.equal(rows.length, n);
  assert(
    rows.every(r => r.state === 'completed' && r.result === 'confirmed'),
    JSON.stringify(rows.find(r => r.state !== 'completed'))
  );
  assert.equal(faux.state.callCount, 2 * n);
  assert.equal(received.filter(Number.isFinite).length, n);
  assert.equal(probe.wait, 0);
  row.hotCopies = { ...copies };
  assert.deepEqual(copies, count());
  const charges = sm.getEntries().filter(e => e.type === 'usage' && e.kind === 'subagent');
  assert.equal(charges.length, n);
  Object.assign(row, {
    dispatchMs: stats(dispatch),
    sendMs: stats(delivery),
    deliveryMs: stats(received),
    charges: charges.length,
  });
}
async function javascript() {
  const dispatch = [],
    cancel = [];
  const code = `await tools.wait(); for(let i=0;i<8;i++) await tools.read({path:'fixture.txt'}); await tools.sleep({seconds:180})`;
  const start = now();
  const ids = await Promise.all(Array.from({ length: n }, () => time(dispatch, () => job({ code }))));
  await until(() => probe.wait === n);
  row.allWaitingMs = now() - start;
  row.blocked = memory();
  row.simultaneous = probe.peak;
  const active = now();
  await Promise.all(ids.map(id => send(id, 'go')));
  await until(() => probe.sleep === n);
  assert.equal(probe.read, 8 * n);
  assert.equal(+process.env.PI_CODEMODE_MAX_WORKERS, 11 + n);
  row.calls = probe.read;
  row.activeMs = now() - active;
  row.sleeping = memory();
  await Promise.all(
    ids.map(id =>
      time(cancel, async () => {
        await stop(id);
        assert.equal((await wait(id))[0].reason, 'cancelled');
      })
    )
  );
  assert.equal(+process.env.PI_CODEMODE_MAX_WORKERS, 11);
  assert.equal(faux.state.callCount, 0);
  Object.assign(row, { dispatchMs: stats(dispatch), cancelMs: stats(cancel) });
}
async function mail() {
  const traffic = [],
    read = [],
    timeouts = [];
  const code = `for(let i=0;i<${n};i++) {
    const r=await tools.wait({messageFrom:'${sm.getSessionId()}'});
    if(r.message.input!==String(i))throw Error('wrong order');
  } return (await tools.wait()).message.input;`;
  const id = await job({ code });
  const outstanding = wait(id);
  const early = await job({ code: `await tools.send({to:'${id}',input:'received'})` });
  assert.equal((await wait(early))[0].reason, 'completed');
  const peer = await job({ command: 'exec cat', stdin: true });
  copies = count();
  for (let i = 0; i < n; i++) await time(traffic, () => send(id, String(i)));
  const [result] = await outstanding;
  assert.equal(result.reason, 'completed', result.error);
  assert.match(result.output, /received/);
  for (let i = 0; i < n; i++) {
    const r = await time(timeouts, () => tool('wait', { completionOf: peer, timeout_ms: i % 2 === 0 ? 1 : 0 }));
    assert.equal(r.event, 'timeout');
    assert.equal((await time(read, () => wait(id)))[0].id, id);
  }
  await stop(peer);
  await wait(peer);
  assert.deepEqual(copies, count());
  Object.assign(row, { sendMs: stats(traffic), lookupMs: stats(read), timeoutMs: stats(timeouts), hotCopies: copies });
}
let files;
try {
  global.gc();
  await tick();
  row.before = memory();
  const start = now(),
    cpu = process.cpuUsage();
  lag.length = 0;
  last = now();
  files = await { quiet, retained, resume, bash, agents, javascript, mail }[name]();
  row.cpuMs = cpuMs(cpu);
  row.ms = now() - start;
  await sleep(12);
  row.lagMs = stats(lag);
  row.after = memory();
} finally {
  const t = now();
  clearInterval(heartbeat);
  clearTimeout(watch);
  await runner.emit({ type: 'session_shutdown', reason: 'quit' });
  session.dispose();
  await tick();
  row.cleanupMs = now() - t;
  if (files) assert(!files.some(existsSync));
  assert.deepEqual(errors, []);
  global.gc();
  row.cleanup = memory();
  assert(!row.cleanup.children);
  assert.equal(process.env.PI_CODEMODE_MAX_WORKERS, undefined);
  Object.assign(row, {
    minAvailableMiB: minAvailable,
    peakThreads: Math.max(peakThreads, row.blocked?.threads ?? 0),
    peakRssMiB: process.resourceUsage().maxRSS / 1024,
  });
}
console.log(JSON.stringify(row));
