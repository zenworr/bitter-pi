import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { setImmediate as tick } from 'node:timers/promises';

const root = resolve(import.meta.dirname, '..');
const rounds = 7;
const now = () => performance.now();

// A fresh SDK, transform cache and empty profile per cell. Do not inherit provider settings.
function run(profile, size, paths) {
  const home = mkdtempSync(join(tmpdir(), 'pi-turns-'));
  try {
    const cwd = join(home, 'project');
    const agentDir = join(home, 'agent');
    mkdirSync(join(cwd, '.git'), { recursive: true });
    mkdirSync(agentDir);
    const deps = join(root, 'node_modules');
    const reads = new Set([import.meta.filename, deps, realpathSync(deps), home]);
    if (size === 'scale') reads.add(join(root, 'benchmarks/scale.mjs'));
    for (const path of paths) {
      // Package entries can import siblings. Standalone files need no profile access.
      const dir = dirname(path);
      const pkg = [dir, dirname(dir)].find(p => existsSync(join(p, 'package.json')));
      reads.add(pkg ?? path);
    }
    const result = spawnSync(process.execPath, [
      ...(size === 'scale' ? ['--max-old-space-size=8192'] : []),
      '--permission', '--allow-worker', '--disable-warning=PERM0006', `--allow-fs-write=${home}`,
      ...Array.from(reads, path => `--allow-fs-read=${path}`), import.meta.filename, size, ...paths,
    ], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'], env: {
      HOME: home, TMPDIR: home, PI_CODING_AGENT_DIR: agentDir, PI_OFFLINE: '1',
      JITI_FS_CACHE: join(home, 'jiti'), PI_CODEMODE_MAX_WORKERS: '1',
    } });
    if (result.error) throw result.error;
    assert.equal(result.status, 0, `${profile}/${size} failed`);
    return { profile, size, ...JSON.parse(result.stdout) };
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

async function measure(size, paths) {
  const cwd = process.cwd();
  const { HOME: home, PI_CODING_AGENT_DIR: agentDir } = process.env;
  assert(process.permission && process.env.PI_OFFLINE && cwd === join(home, 'project'));
  let blocked = 0;
  globalThis.fetch = Socket.prototype.connect = () => { blocked++; throw Error('offline benchmark'); };
  const { fauxProvider, fauxAssistantMessage: reply, fauxToolCall, getDeclaredTools, InMemoryCredentialStore } =
    await import('@earendil-works/pi-ai');
  const { createAgentSession, createCodemodeExtension, DefaultResourceLoader, initTheme,
    ModelRuntime, SessionManager, SettingsManager, VERSION } = await import('@earendil-works/pi-coding-agent');
  assert.equal(VERSION, '1.10.0');
  initTheme('dark');
  const modelRuntime = await ModelRuntime.create({ credentials: new InMemoryCredentialStore(),
    modelsPath: null, refreshOnCreate: false });
  const faux = fauxProvider({ tokenSize: { min: 8, max: 8 } });
  modelRuntime.registerNativeProvider(faux.provider);
  const script = () => reply(fauxToolCall('codemode', { code: 'return 6 * 7' }), { stopReason: 'toolUse' });

  const file = join(home, 'saved.jsonl');
  const scale = size === 'scale' && await import('./scale.mjs');
  const log = scale ? scale.largeLog(file, SessionManager.inMemory(cwd).getHeader(), reply, fauxToolCall) : undefined;
  if (size === 'long') {
    const fixture = SessionManager.inMemory(cwd);
    let keep;
    for (let i = 1024; i > 0; i--) {
      const id = fixture.appendMessage({ role: 'user', content: `Check sample ${i}`, timestamp: Date.now() });
      if (i === 8) keep = id;
      const call = script();
      fixture.appendMessage(call);
      fixture.appendMessage({ role: 'toolResult', toolCallId: call.content[0].id, toolName: 'codemode',
        content: [{ type: 'text', text: 'Script completed\n42' }], isError: false, timestamp: Date.now() });
      fixture.appendMessage(reply('The result is 42.'));
    }
    fixture.appendCompaction('Earlier samples checked.', keep, 90000);
    writeFileSync(file, [fixture.getHeader(), ...fixture.getEntries()].map(e => JSON.stringify(e) + '\n').join(''));
  }

  const start = now();
  const settingsManager = SettingsManager.inMemory({ defaultTools: ['+codemode'], cacheWarming: 'off', retry: { enabled: false } });
  const resourceLoader = new DefaultResourceLoader({ cwd, agentDir, settingsManager, noExtensions: true,
    noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
    additionalExtensionPaths: paths, extensionFactories: [createCodemodeExtension()] });
  await resourceLoader.reload();
  const loaded = now();
  const { extensions, errors } = resourceLoader.getExtensions();
  assert.deepEqual(errors, []);
  assert.equal(extensions.length, paths.length + 1);
  const sm = size === 'fresh' ? SessionManager.create(cwd, home) : SessionManager.open(file, home);
  const opened = now();
  assert.equal(sm.getEntryCount(), log?.entries ?? (size === 'long' ? 4097 : 0));

  // Pi also constructs temporary session managers for boundary hooks. Count those separately.
  const counters = () => ({ projections: 0, previews: 0, branches: 0, copies: 0, lookups: 0, projectionMs: 0 });
  let row = counters();
  const proto = SessionManager.prototype;
  const project = proto.buildSessionProjection;
  proto.buildSessionProjection = function (...args) {
    row[this === sm ? 'projections' : 'previews']++;
    const t = now();
    const result = project.apply(this, args);
    row.projectionMs += now() - t;
    return result;
  };
  for (const [method, key] of [['getBranch', 'branches'], ['getEntries', 'copies'], ['getEntry', 'lookups']]) {
    const fn = sm[method];
    sm[method] = function (...args) { row[key]++; return fn.apply(this, args); };
  }
  const { session } = await createAgentSession({ cwd, agentDir, modelRuntime, model: faux.getModel(),
    sessionManager: sm, settingsManager, resourceLoader });
  const failures = [];
  const runner = session.extensionRunner;
  try {
    const created = now();
    await session.bindExtensions({ mode: 'tui', uiContext: runner.getUIContext(), onError: e => failures.push(e) });
    const bound = now();
    const startup = { ...row, ms: bound - start, load: loaded - start, open: opened - loaded,
      create: created - opened, bind: bound - created };
    assert(runner.hasUI());
    assert.equal(runner.createContext().mode, 'tui');
    assert.equal(session.messages.length, size === 'fresh' ? 0 : 33);
    assert(session.getActiveToolNames().includes('codemode'));
    const callable = session.getCallableToolNames();
    const turns = { text: [], code: [] };
    let declared, toolStart, results;
    session.subscribe(event => {
      if (event.type === 'tool_execution_start') toolStart = now();
      if (event.type === 'tool_execution_end') {
        row.toolMs = now() - toolStart;
        results.push(event);
      }
    });
    for (let i = 0; i <= rounds; i++) {
      for (const kind of i % 2 ? ['code', 'text'] : ['text', 'code']) {
        const code = kind === 'code';
        row = counters();
        results = [];
        const replies = code ? [script(), reply('ok')] : [reply('ok')];
        faux.setResponses(replies.map(message => async (ctx, opts, _state, model) => {
          declared ??= getDeclaredTools(ctx.messages);
          // The faux transport normally skips the pre-request hook.
          await opts.onPayload({ messages: ctx.messages }, model);
          return message;
        }));
        const before = faux.state.callCount;
        const t = now();
        await session.prompt('Check the sample.');
        row.ms = now() - t;
        await tick(); // Count deferred work without charging it to prompt latency.
        assert.deepEqual(failures, []);
        assert.equal(faux.state.callCount - before, replies.length);
        assert.equal(session.getLastAssistantText(), 'ok');
        assert.equal(results.length, Number(code));
        if (code) {
          const [event] = results;
          assert.equal(event.toolName, 'codemode');
          assert(!event.isError && row.toolMs > 0);
          assert.match(event.result.content.map(c => c.text).join(''), /^Script completed[\s\S]*\n42\s*$/);
        }
        turns[kind].push(row);
      }
    }
    assert(declared.some(tool => tool.name === 'codemode'));
    const names = declared.map(tool => tool.name);
    const indirect = callable.filter(name => !names.includes(name));
    row = counters();
    const history = scale && paths.length ? await scale.inspectLog(session) : undefined;
    return { startup, declared: names, indirect, bytes: Buffer.byteLength(JSON.stringify(declared)), turns,
      log, history, peakRssMiB: process.resourceUsage().maxRSS / 1024 };
  } finally {
    await runner.emit({ type: 'session_shutdown', reason: 'quit' });
    session.dispose();
    assert.deepEqual(failures, []);
    assert.equal(blocked, 0);
  }
}

// Compare individual prompts, not medians: a single extra full-history pass matters.
function checkIdle(core, candidate) {
  for (const name of ['agent_run', 'job_run', 'processes', 'send', 'wait', 'stop', 'history', 'archive', 'session', 'compact']) {
    assert(candidate.declared.includes(name), `missing declaration: ${name}`);
  }
  for (const name of ['store_keys', 'browser']) {
    assert(candidate.indirect.includes(name), `expected Code Mode-only ${name}`);
  }
  // Compare the declaration delta, not the SDK's own evolving tool surface.
  const extraBytes = candidate.bytes - core.bytes;
  candidate.extraDeclarationBytes = extraBytes;
  if (extraBytes > 11 * 1024) {
    console.warn(`${core.size}: review tool declaration growth (${extraBytes} bytes over core, above 11 KiB).`);
  }
  function check(label, row, control, extraBranch) {
    const limits = { projections: control.projections, previews: 0, copies: control.copies,
      branches: control.branches + Number(extraBranch), lookups: 8 };
    for (const [key, limit] of Object.entries(limits)) {
      assert(row[key] <= limit, `${core.size}/${label}: ${key} ${row[key]} > ${limit}`);
    }
  }
  check('startup', candidate.startup, core.startup, true);
  for (const [kind, rows] of Object.entries(candidate.turns)) {
    rows.forEach((row, i) => check(`${kind}/${i}`, row, core.turns[kind][i], kind === 'text' && i === 0));
  }
}

function report({ turns, ...summary }) {
  const median = values => values.sort((a, b) => a - b)[Math.floor(values.length / 2)];
  for (const [kind, [first, ...warm]] of Object.entries(turns)) {
    summary[kind] = { firstMs: first.ms };
    for (const key of Object.keys(first)) summary[kind][key] = median(warm.map(row => row[key]));
  }
  console.log(JSON.stringify(summary, (_, v) => typeof v === 'number' ? Number(v.toFixed(3)) : v));
}

const args = process.argv.slice(2);
if (process.permission) {
  console.log(JSON.stringify(await measure(args[0], args.slice(1))));
} else {
  const scale = args.length === 1 && args[0] === '--scale';
  const custom = args.length && !scale;
  const paths = custom ? args.map(p => realpathSync(p)) :
    JSON.parse(readFileSync(join(root, 'package.json'))).pi.extensions.map(path => join(root, path));
  for (const size of scale ? ['scale'] : ['fresh', 'long']) {
    const core = run('core', size, []);
    report(core);
    const other = run(custom ? 'baseline' : 'suite', size, paths);
    if (!custom) checkIdle(core, other);
    report(other);
  }
}
