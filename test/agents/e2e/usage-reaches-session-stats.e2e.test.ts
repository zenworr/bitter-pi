import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  createAssistantMessageEventStream, fauxAssistantMessage, fauxProvider, fauxToolCall,
  type ToolCall, type Usage,
} from '@earendil-works/pi-ai';
import {
  type AgentSession, createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager,
} from '@earendil-works/pi-coding-agent';
import { expect, it, onTestFinished, vi } from 'vitest';
import { Agents } from '../../../src/agents/agents.ts';
import agents from '../../../extensions/agents.ts';
import { listing, agentCall, execute, start, collect, runAgent, poll, project, runPrintMode, toolResults, type Responder } from '../helpers/print-mode-runner.ts';

// Distinct components and exactly representable costs make even small duplicate charges visible.
function usage(n: number): Usage {
  return {
    input: 101 * n, output: 7 * n, cacheRead: 901 * n, cacheWrite: 31 * n, totalTokens: 1040 * n,
    cost: { input: n / 256, output: n / 128, cacheRead: n / 512, cacheWrite: n / 1024, total: 15 * n / 1024 },
  };
}
const charge = (n: number, note = 'meter', provider = 'metered', model = 'reader') =>
  ({ kind: 'subagent', provider, model, note, usage: usage(n) });
const read = () => fauxToolCall('read', { path: '.pi/subagents.json' });
const task = { subagent_type: 'meter', description: 'inspect', prompt: 'Inspect the project.', notify: false };

type Stats = ReturnType<AgentSession['getSessionStats']>;
function expectDelta(before: Stats, after: Stats, n: number, reply = usage(0)) {
  const expected = usage(n);
  for (const key of ['input', 'output', 'cacheWrite', 'cacheRead', 'total'] as const) {
    const field = key === 'total' ? 'totalTokens' : key;
    expect(after.tokens[key] - before.tokens[key] - reply[field], key).toBe(expected[field]);
  }
  expect(after.cost - before.cost - reply.cost.total).toBeCloseTo(expected.cost.total, 12);
}

interface Turn {
  units: number;
  cost?: Usage['cost'];
  totalTokens?: 0 | 'missing';
  tool?: ToolCall;
  reason?: 'length' | 'error' | 'aborted';
  provider?: string;
  model?: string;
  responseModel?: string;
  measure?: boolean;
  wait?: (signal: AbortSignal) => Promise<void>;
}

// Only the provider boundary is scripted. Pi owns the child loop, tools, events, persistence and stats.
async function metered(turns: Turn[], options: {
  settings?: Record<string, unknown>; globalReport?: boolean; respond?: Responder; warming?: 'idle' | 'streaming' | 'off';
  onChild?: (child: SessionManager) => void;
} = {}) {
  const workspace = project({ rememberAgents: false, ...options.settings });
  const requests: { retention?: string; maxTokens?: number }[] = [];
  if (options.warming) writeFileSync(join(workspace.agentDir, 'settings.json'), JSON.stringify({ cacheWarming: options.warming }));
  if (options.globalReport !== undefined) {
    writeFileSync(join(workspace.agentDir, 'subagents.json'), JSON.stringify({ reportUsage: options.globalReport }));
  }
  if (options.onChild) {
    const probe = join(workspace.agentDir, 'observe.mjs');
    vi.stubGlobal('observeMeter', options.onChild);
    onTestFinished(() => { vi.unstubAllGlobals(); });
    writeFileSync(probe, `export default pi => pi.on('session_start', (_, ctx) => globalThis.observeMeter(ctx.sessionManager));`);
    workspace.extensions(probe);
  }
  workspace.profile('meter', `model: metered/reader\ntools: read\nextensions: ${!!options.onChild}`);
  workspace.profile('lead', 'model: metered/reader\nallowed_subagents: meter\nextensions: false');
  const sessionManager = SessionManager.create(workspace.cwd, workspace.sessionDir);
  const live: Promise<unknown>[] = [];
  const snapshots: Stats[] = [];
  const run = await runPrintMode({
    workspace, sessionManager, respond: options.respond ?? (() => 'Ready.'),
    async duringTurn(parent) {
      const model = fauxProvider({ provider: 'metered', models: [{ id: 'reader' }] }).getModel();
      if (options.warming) {
        model.cost = { input: 12, output: 15, cacheRead: 0.1, cacheWrite: 12 };
        model.promptCache = { short: 11, long: 11 }; // Pi refreshes after one second.
      }
      parent.modelRuntime.registerProvider(model.provider, {
        api: model.api, apiKey: 'offline', baseUrl: model.baseUrl, models: [model],
        streamSimple(_, _ctx, request) {
          // A lead that delegated waits for its result before doing the rest of its work.
          const last = _ctx.messages.at(-1);
          if (last?.role === 'toolResult' && last.toolName === 'agent_run') {
            const stream = createAssistantMessageEventStream();
            const message = { ...fauxAssistantMessage(poll(toolResults(_ctx)[0]), {stopReason: 'toolUse'}), usage: usage(0) };
            stream.push({type: 'start', partial: message});
            stream.push({type: 'done', reason: 'toolUse', message});
            stream.end();
            return stream;
          }
          requests.push({ retention: request?.cacheRetention, maxTokens: request?.maxTokens });
          const turn = turns[snapshots.length];
          snapshots.push(parent.getSessionStats());
          if (!turn) throw Error('Unexpected extra child inference');
          if (turn.measure) live.push(execute(parent,'processes').then(listing).then(rows=>rows.filter(r=>r.kind==='agent'&&r.parentId===sessionManager.getSessionId())));
          const reason = turn.reason ?? (turn.tool ? 'toolUse' : 'stop');
          const billed = usage(turn.units);
          if (turn.cost) billed.cost = turn.cost;
          // Some providers omit the required total or leave its zero initializer untouched.
          if (turn.totalTokens === 'missing') Reflect.deleteProperty(billed, 'totalTokens');
          else if (turn.totalTokens !== undefined) billed.totalTokens = turn.totalTokens;
          const message = {
            ...fauxAssistantMessage(turn.tool ?? 'metered answer', { stopReason: reason,
              errorMessage: reason === 'error' ? 'invalid request: rejected' : undefined }),
            api: model.api, provider: turn.provider ?? model.provider, model: turn.model ?? model.id,
            responseModel: turn.responseModel, usage: billed,
          };
          const stream = createAssistantMessageEventStream();
          stream.push({ type: 'start', partial: message });
          function finish() {
            if (reason === 'error' || reason === 'aborted') stream.push({ type: 'error', reason, error: message });
            else stream.push({ type: 'done', reason, message });
            stream.end();
          }
          if (turn.wait) void turn.wait(request!.signal!).then(finish);
          else if (turn.measure) void live.at(-1)!.then(finish);
          else finish();
          return stream;
        },
      });
    },
  });
  const parent = run.parentSession;
  const call = (name: string, args: object, signal?: AbortSignal) => execute(parent, name, args, signal);
  const launch = (args={})=>runAgent(parent,{...task,...args});
  const dispatch = (args={})=>start(parent,{...task,...args});
  const entries = () => sessionManager.getEntries().filter(e => e.type === 'usage');
  return { parent, sessionManager, snapshots, live,call,launch,dispatch,entries,requests };
}

it.each([
  { name: 'default', settings: {}, globalReport: undefined, expected: 3 },
  { name: 'global opt-out', settings: {}, globalReport: false, expected: 0 },
  { name: 'project opt-out', settings: { reportUsage: false }, globalReport: true, expected: 0 },
  { name: 'project opt-in', settings: { reportUsage: true }, globalReport: false, expected: 3 },
])('reports once at completion, outside the parent transcript and context ($name)', async ({ settings, globalReport, expected }) => {
  const { parent, snapshots, live, entries, call } = await metered([{ units: 1, tool: read() }, { units: 2, measure: true }], {
    settings, globalReport, respond(ctx) {
      const [receipt]=toolResults(ctx), [answer]=toolResults(ctx,'wait');
      if(!receipt)return agentCall(task);
      return answer ? JSON.parse(answer).results[0].result : poll(receipt);
    },
  });
  expect(snapshots).toHaveLength(2);
  const [before, between] = snapshots;
  expect(before.contextUsage?.percent).toBeGreaterThan(0);
  expect(between).toEqual(before);
  expect(await Promise.all(live)).toMatchObject([[{ state: 'running', ownUsage: usage(1), usage: usage(1) }]]);
  expect(await collect(parent, JSON.parse(toolResults(parent)[0]).id)).toMatchObject({ ownUsage: usage(3), usage: usage(3) });
  expect(entries()).toMatchObject(expected ? [charge(expected)] : []);
  const tool = parent.messages.find(m => m.role === 'toolResult');
  expect(tool).toMatchObject({ toolName: 'agent_run', isError: false });
  expect(tool?.usage).toBeUndefined();
  const last = parent.messages.at(-1);
  if (last?.role !== 'assistant') throw Error('Missing final parent reply');
  // The parent echoes the answer rather than accounting metadata.
  expect(parent.getLastAssistantText()).toContain('metered answer');
  expect(parent.getLastAssistantText()).not.toMatch(/usage|cacheRead|totalTokens|cost|\d+ tokens/i);
  const after = parent.getSessionStats();
  expect(after.totalMessages - before.totalMessages).toBe(2); // Agent result and parent reply only
  expectDelta(before, after, expected, last.usage);
});

it.each([true, false])('tracks nested live totals but bills only each invocation’s own work (reportUsage: %s)', async reportUsage => {
  const { parent, launch, entries, live, snapshots } = await metered([
    {units:1,tool:agentCall(task)}, {units:2,measure:true}, {units:4,measure:true},
  ], { settings: { reportUsage } });
  const before = parent.getSessionStats();
  await expect(launch({ subagent_type: 'lead' })).resolves.toMatchObject({
    type: 'lead', state: 'completed', ownUsage: usage(5), usage: usage(7),
  });
  expect(await Promise.all(live)).toMatchObject([
    [{ type: 'lead', state: 'running', ownUsage: usage(1), usage: usage(1) }],
    [{ type: 'lead', state: 'running', ownUsage: usage(1), usage: usage(3) }],
  ]);
  // Only the quiet grandchild has settled at the start of the lead’s last request.
  expectDelta(before, snapshots[2], reportUsage ? 2 : 0);
  expect(entries()).toMatchObject(reportUsage ? [charge(2), charge(5, 'lead')] : []);
  const after = parent.getSessionStats();
  expectDelta(before, after, reportUsage ? 7 : 0);
  expect(after.totalMessages).toBe(before.totalMessages);
  expect(after.contextUsage).toEqual(before.contextUsage);
});

it('persists one delta per invocation, not per turn, lifetime total, or result read', async () => {
  const { parent, sessionManager, launch, entries, call, snapshots } = await metered([
    ...Array.from({ length: 10 }, () => ({ units: 1, tool: read() })), { units: 2 }, { units: 4 }, { units: 8 },
  ], { settings: { rememberAgents: true } });
  const before = parent.getSessionStats();
  const start = sessionManager.getEntries().length;
  const {id}=await launch();
  expect(entries()).toMatchObject([charge(12)]);
  const afterLong = sessionManager.getEntries().length;
  await expect(launch()).resolves.toMatchObject({ state: 'completed' });
  // Eleven turns and one turn must grow the parent by the same number of entries, including custom records.
  expect(sessionManager.getEntries().length - afterLong).toBe(afterLong - start);
  await expect(launch({resume:id})).resolves.toMatchObject({ state: 'completed' });
  for (let i = 0; i < 2; i++) {
    await expect(collect(parent,id)).resolves.toMatchObject({ state: 'completed' });
  }
  expect(snapshots).toHaveLength(13);
  expectDelta(before, snapshots[11], 12);
  expectDelta(before, parent.getSessionStats(), 24);
  expect(entries()).toMatchObject([charge(12), charge(4), charge(8)]);
  const saved = SessionManager.open(sessionManager.getSessionFile()!);
  expect(saved.getEntries().filter(e => e.type === 'usage')).toEqual(entries());
});

it('groups nonconsecutive responses by actual provider and model, not the selected profile model', async () => {
  const { launch, entries } = await metered([
    { units: 1, provider: 'routed', tool: read() }, { units: 2, provider: 'routed', model: 'writer', tool: read() },
    { units: 4, tool: read() }, { units: 8, provider: 'routed' },
  ]);
  await expect(launch()).resolves.toMatchObject({ state: 'completed' });
  expect(entries()).toHaveLength(3);
  for (const expected of [charge(9, 'meter', 'routed'), charge(2, 'meter', 'routed', 'writer'), charge(4)]) {
    expect(entries()).toContainEqual(expect.objectContaining(expected));
  }
});

it('prefers responseModel when a single requested model routes to different response models', async () => {
  const { launch, entries } = await metered([
    { units: 1, responseModel: 'reader-a', tool: read() }, { units: 2, responseModel: 'reader-b', tool: read() },
    { units: 4, responseModel: 'reader-a' },
  ]);
  await expect(launch()).resolves.toMatchObject({ state: 'completed' });
  expect(entries()).toHaveLength(2);
  expect(entries()).toContainEqual(expect.objectContaining(charge(5, 'meter', 'metered', 'reader-a')));
  expect(entries()).toContainEqual(expect.objectContaining(charge(2, 'meter', 'metered', 'reader-b')));
});

it.each(['error', 'length', 'aborted'] as const)('includes the terminal %s response and earlier work once', async reason => {
  const { launch, entries } = await metered([{ units: 1, tool: read() }, { units: 2, reason }]);
  await expect(launch()).resolves.toMatchObject({ state: 'error', modelStopReason: reason });
  expect(entries()).toMatchObject([charge(3)]);
});

it('keeps token-only and cost-only charges even when the other component is zero', async () => {
  const { launch, entries } = await metered([{ units: 1, cost: usage(0).cost }, { units: 0, cost: usage(2).cost }]);
  await launch();
  await launch();
  expect(entries()).toMatchObject([
    { usage: { ...usage(1), cost: usage(0).cost } }, { usage: { ...usage(0), cost: usage(2).cost } },
  ]);
});

it.each(['missing', 0] as const)('counts positive token components at zero cost with totalTokens=%s', async totalTokens => {
  const cost = usage(0).cost;
  const { parent, launch, entries } = await metered([{ units: 1, totalTokens, cost }]);
  const before = parent.getSessionStats();
  await expect(launch()).resolves.toMatchObject({ state: 'completed' });
  const { input, output, cacheRead, cacheWrite } = usage(1);
  expect(entries()).toMatchObject([{ kind: 'subagent', usage: { input, output, cacheRead, cacheWrite, cost } }]);
  const after = parent.getSessionStats();
  expect(after.tokens.total - before.tokens.total).toBe(input + output + cacheRead + cacheWrite);
  expect(after.cost).toBe(before.cost);
});

it('does not invent a charge for an unmetered failure', async () => {
  const { launch, entries } = await metered([{ units: 0, reason: 'error' }]);
  await expect(launch()).resolves.toMatchObject({ state: 'error', modelStopReason: 'error' });
  expect(entries()).toEqual([]);
});

// Keep a real stream in flight until cancellation or an explicit test release. No sleep races.
function pause() {
  const gate = Promise.withResolvers<void>();
  let request: AbortSignal | undefined;
  return {
    wait(signal: AbortSignal) {
      request = signal;
      signal.addEventListener('abort', () => gate.resolve(), { once: true });
      return gate.promise;
    },
    release: gate.resolve,
    async entered() {
      await vi.waitFor(() => expect(request?.aborted).toBe(false), { timeout: 5000 });
      return request!;
    },
  };
}

it('counts distinct tool, standalone and branch summary usage even off the final child branch', async () => {
  const stream = pause();
  let child!: SessionManager;
  const {dispatch,entries,parent} = await metered([{ units: 1, wait: stream.wait }], {
    onChild(session) { child = session; },
  });
  try {
    const {id}=await dispatch() as { id: string };
    await stream.entered();
    // These are separate SDK records, even when two have identical token counts.
    const fork = child.getLeafId();
    child.appendMessage({ role: 'toolResult', toolCallId: 'call', toolName: 'lookup', timestamp: Date.now(),
      content: [], isError: false, usage: usage(2) });
    child.appendUsage('native-compaction', 'external', 'writer', usage(2));
    child.branchWithSummary(fork, 'Summary', undefined, true, usage(4));
    stream.release();
    expect(await collect(parent,id)).toMatchObject({
      state: 'completed', ownUsage: usage(9), usage: usage(9),
    });
    expect(entries()).toMatchObject([charge(7), charge(2, 'meter', 'external', 'writer')]);
  } finally { stream.release(); }
});

it.each([
  ['idle', false], ['idle', true], ['streaming', false], ['off', true],
] as const)('respects %s warming only during active work (isolated: %s)', async (warming, isolated) => {
  const stream = pause();
  const { launch, requests, entries, parent } = await metered([
    { units: 50, tool: read() }, { units: 51, wait: stream.wait }, { units: 2, responseModel: 'refresher' },
  ], { warming });
  const active = warming !== 'off';
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  try {
    const result = launch({ isolated });
    await stream.entered();
    await vi.advanceTimersByTimeAsync(1000);
    expect(requests).toHaveLength(active ? 3 : 2);
    for (const request of requests) expect(request.retention).toBeUndefined();
    if (active) expect(requests[2].maxTokens).toBe(1);
    stream.release();
    const total = usage(active ? 103 : 101);
    await expect(result).resolves.toMatchObject({ state: 'completed', ownUsage: total, usage: total });
    // Even when Pi is configured for idle warming, a settled child must never keep spending.
    await vi.advanceTimersByTimeAsync(2000);
    expect(requests).toHaveLength(active ? 3 : 2);
    expect(entries()).toMatchObject(active ? [charge(101), charge(2, 'meter', 'metered', 'refresher')] : [charge(101)]);
    expect(parent.settingsManager.getCacheWarmingMode()).toBe('idle');
    expect(SettingsManager.create(parent.sessionManager.getCwd()).getCacheWarmingMode()).toBe(warming);
  } finally { stream.release(); vi.useRealTimers(); }
});

it('cold resumes past a historical cache warm without billing it or accepting other suffixes', async () => {
  const {launch,parent,entries,sessionManager} = await metered([{ units: 1 }, { units: 2 }], {
    settings: { rememberAgents: true },
  });
  vi.useFakeTimers({ toFake: ['Date','setTimeout','clearTimeout'] });
  try {
    const { id } = await launch() as { id: string };
    const file = () => {
      const saved = sessionManager.getEntries().findLast(e => e.type === 'custom' && e.customType === 'subagents:record');
      if (saved?.type !== 'custom') throw Error('Missing child checkpoint');
      return (saved.data as { sessionFile: string }).sessionFile;
    };
    await vi.advanceTimersByTimeAsync(660_000);
    expect(await collect(parent,id)).toMatchObject({ id, saved: true, ownUsage: usage(1) });
    SessionManager.open(file()).appendUsage('cache_warm', 'metered', 'reader', usage(8));
    await expect(launch({ resume: id })).resolves.toMatchObject({ state: 'completed', ownUsage: usage(3) });
    await vi.advanceTimersByTimeAsync(660_000);
    SessionManager.open(file()).appendUsage('other', 'metered', 'reader', usage(16));
    await expect(launch({ resume: id })).resolves.toMatchObject({ state: 'error', error: expect.stringContaining('Saved agent conversation changed') });
    expect(entries()).toMatchObject([charge(1), charge(2)]);
  } finally { vi.useRealTimers(); }
});

it.each(['caller', 'stop', 'timeout', 'shutdown'])('includes usage reported while cooperatively aborting on %s', async mode => {
  const stream = pause();
  const {parent,dispatch,call,entries} = await metered([
    { units: 1, tool: read() }, { units: 2, reason: 'aborted', wait: stream.wait },
  ]);
  const before = parent.getSessionStats();
  const caller = new AbortController();
  // Advance only the time limit and its one-minute grace period, not the SDK's I/O.
  if (mode === 'timeout') vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    const {id}=await dispatch(mode==='timeout'?{max_minutes:1}:{});
    const result=collect(parent,id);
    const interrupted=mode==='caller'?execute(parent,'wait',{completionOf:id},caller.signal):undefined;
    const signal = await stream.entered();
    expect(entries()).toEqual([]);
    if(interrupted){
      caller.abort();
      await expect(interrupted).rejects.toMatchObject({name:'AbortError'});
      expect(signal.aborted).toBe(false);
    }
    if(mode==='caller'||mode==='stop') await call('stop',{id});
    if (mode === 'shutdown') await parent.extensionRunner.emit({ type: 'session_shutdown', reason: 'quit' });
    if (mode === 'timeout') {
      await vi.advanceTimersByTimeAsync(60_000);
      expect(signal.aborted).toBe(false);
      expect(entries()).toEqual([]);
      await vi.advanceTimersByTimeAsync(60_000);
    }
    expect(signal.aborted).toBe(true);
    await expect(result).resolves.toMatchObject({
      state: mode === 'timeout' ? 'aborted' : 'stopped',
      stopReason: mode === 'timeout' ? 'time' : mode === 'shutdown' ? 'session_end' : 'caller',
    });
    expect(entries()).toMatchObject([charge(3)]);
    expectDelta(before, parent.getSessionStats(), 3);
  } finally {
    stream.release();
    if (mode === 'timeout') vi.useRealTimers();
  }
});

it('isolates overlapping invocations of the same profile that finish in reverse order', async () => {
  const stream = pause();
  const { launch, entries } = await metered([
    { units: 1, tool: read() }, { units: 2, wait: stream.wait }, { units: 4 },
  ]);
  try {
    const first = launch();
    await stream.entered();
    await expect(launch()).resolves.toMatchObject({ state: 'completed' });
    expect(entries()).toMatchObject([charge(4)]);
    stream.release();
    await expect(first).resolves.toMatchObject({ state: 'completed' });
    expect(entries()).toMatchObject([charge(4), charge(3)]);
  } finally { stream.release(); }
});

it('attributes the complete invocation to the input in effect when the child finishes', async () => {
  const stream = pause();
  const {parent,dispatch,sessionManager,entries} = await metered([
    { units: 1, tool: read() }, { units: 2, wait: stream.wait },
  ], { respond(ctx) {
    if (ctx.messages.filter(m => m.role === 'user').length > 1) stream.release();
    return 'Ready.';
  } });
  try {
    await dispatch();
    await stream.entered();
    expect(entries()).toEqual([]);
    await parent.prompt('A new input while the child is working.');
    const branch = sessionManager.getBranch();
    const latest = branch.findLastIndex(e => e.type === 'message' && e.message.role === 'user');
    expect(branch.filter(e => e.type === 'message' && e.message.role === 'user')).toHaveLength(2);
    expect(branch.slice(latest + 1).filter(e => e.type === 'usage')).toMatchObject([charge(3)]);
    expect(entries()).toHaveLength(1);
  } finally { stream.release(); }
});

it.each([false, true])('parks a completion while an earlier session_tree handler holds the new leaf (notify: %s)', async notify => {
  // The print-mode helper loads Agents first. Use ordered SDK factories to expose the navigation race.
  const { cwd, agentDir, profile } = project({ rememberAgents: false });
  profile('meter', 'extensions: false');
  vi.stubEnv('HOME', agentDir).stubEnv('PI_CODING_AGENT_DIR', agentDir);
  onTestFinished(() => { vi.unstubAllEnvs(); });
  const tree = SessionManager.inMemory(cwd);
  const root = tree.appendCustomEntry('root');
  const sibling = tree.appendCustomEntry('sibling');
  tree.branch(root);
  tree.appendCustomEntry('original');
  const stream = pause();
  const faux = fauxProvider({ models: [{ id: 'reader' }] });
  faux.setResponses([async (_, options) => {
    await stream.wait(options!.signal!);
    return fauxAssistantMessage('metered answer');
  }, fauxAssistantMessage('ack')]);
  const modelRuntime = await ModelRuntime.create({ refreshOnCreate: false, modelsPath: null });
  modelRuntime.registerNativeProvider(faux.provider);
  await modelRuntime.setRuntimeApiKey('faux', 'test');
  const settingsManager = SettingsManager.inMemory({ retry: { enabled: false } }, { projectTrusted: true });
  let pausedAt: string | null | undefined;
  const resourceLoader = new DefaultResourceLoader({
    cwd, agentDir, settingsManager, noContextFiles: true, noSkills: true,
    extensionFactories: [pi => {
      pi.on('session_tree', async event => {
        if (event.newLeafId !== sibling) return;
        pausedAt = tree.getLeafId();
        stream.release();
        await completion; // Agents has not received session_tree yet, but Pi already changed branches.
        if (notify) await new Promise(resolve => setTimeout(resolve, 400)); // Let the idle wake run here.
      });
    }, agents],
  });
  await resourceLoader.reload();
  const { session } = await createAgentSession({
    cwd, agentDir, modelRuntime, model: faux.getModel(), sessionManager: tree, settingsManager, resourceLoader,
  });
  onTestFinished(async () => {
    stream.release();
    try { await session.extensionRunner.emit({ type: 'session_shutdown', reason: 'quit' }); }
    finally { session.dispose(); }
  });
  await session.bindExtensions({});
  const spawn = vi.spyOn(Agents.prototype, 'spawn');
  onTestFinished(() => spawn.mockRestore());
  const result = session.getToolDefinition('agent_run')!.execute('test', { ...task, notify }, undefined, undefined,
    session.extensionRunner.createToolContext('test', undefined));
  await stream.entered();
  const completion = spawn.mock.results[0].value.done;
  const dispatch = tree.getLeafId()!;
  await session.navigateTree(sibling);
  expect(pausedAt).toBe(sibling);
  await expect(result).resolves.toMatchObject({ structuredContent:{invocation:1} });
  const notices = () => tree.getBranch().filter(e => e.type === 'custom_message' && e.customType === 'bitter-pi:mail');
  expect(notices()).toEqual([]);
  expect.soft(tree.getBranch().filter(e => e.type === 'usage')).toEqual([]);
  await session.navigateTree(dispatch);
  if (notify) {
    await vi.waitFor(() => expect(notices()).toHaveLength(1), { timeout: 3000 });
    await session.waitForIdle();
  }
  const charges = tree.getBranch().filter(e => e.type === 'usage');
  expect(charges).toMatchObject([{ kind: 'subagent', provider: 'faux', model: 'reader' }]);
  expect(charges[0].usage.totalTokens).toBeGreaterThan(0);
  expect(tree.getEntries().filter(e => e.type === 'usage')).toEqual(charges);
}, 10_000);

it('parks nested charges off branch and flushes once only on return to the dispatch branch', async () => {
  const stream = pause();
  const {parent,dispatch,sessionManager:tree,entries} = await metered([
    {units:1,tool:agentCall(task)}, {units:2,wait:stream.wait}, {units:4},
  ]);
  const branchCharges = () => tree.getBranch().filter(e => e.type === 'usage');
  const root = tree.getBranch()[0].id;
  try {
    const {id}=await dispatch({subagent_type:'lead'});
    await stream.entered();
    const position = tree.getLeafId()!;
    await parent.navigateTree(root);
    stream.release();
    await parent.prompt('Work on another branch.');
    const sibling = tree.getLeafId()!;
    expect(entries()).toEqual([]);
    await parent.navigateTree(position);
    expect(await collect(parent,id)).toMatchObject({state:'completed'});
    const charged = tree.getLeafId()!;
    expect(branchCharges()).toMatchObject([charge(2), charge(5, 'lead')]);
    await parent.navigateTree(sibling);
    expect(branchCharges()).toEqual([]);
    await parent.navigateTree(charged);
    expect(branchCharges()).toEqual(entries());
    expect(entries()).toHaveLength(2);
  } finally { stream.release(); }
});
