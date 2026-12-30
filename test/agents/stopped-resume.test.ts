import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { type FauxResponseFactory, contentText, fauxAssistantMessage as reply, fauxProvider, fauxToolCall } from '@earendil-works/pi-ai';
import {
  type AgentSession, createAgentSession, createEventBus, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager,
} from '@earendil-works/pi-coding-agent';
import { expect, it, onTestFinished, vi } from 'vitest';
import agents from '../../src/agents/index.ts';
import type { RecordData } from '../../src/agents/types.ts';
import { collect, runAgent, execute, project, toolResults } from './helpers/print-mode-runner.ts';

const tokens = (input: number) => ({
  input, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: input,
  cost: { input, output: 0, cacheRead: 0, cacheWrite: 0, total: input },
});

async function setup(extension?: string, settings = {}) {
  const { cwd, agentDir, sessionDir, profile, extensions } = project(settings);
  if (extension) extensions(extension);
  const previous = process.cwd();
  const eventBus = createEventBus();
  let parent: AgentSession;
  async function close() {
    try { await parent.extensionRunner.emit({ type: 'session_shutdown', reason: 'quit' }); }
    finally { parent.dispose(); }
  }
  onTestFinished(async () => {
    try { if (parent) await close(); }
    finally { process.chdir(previous); vi.unstubAllEnvs(); }
  });
  process.chdir(cwd);
  vi.stubEnv('HOME', agentDir).stubEnv('PI_CODING_AGENT_DIR', agentDir)
    .stubEnv('PI_CODING_AGENT_SESSION_DIR', sessionDir).stubEnv('PI_OFFLINE', '1');
  profile('audit', `model: [faux/reviewer]\ntools: read\nextensions: ${!!extension}\nskills: false`);
  const faux = fauxProvider({ models: [{ id: 'reviewer' }] });
  const modelRuntime = await ModelRuntime.create({ refreshOnCreate: false, modelsPath: null });
  modelRuntime.registerNativeProvider(faux.provider);
  await modelRuntime.setRuntimeApiKey('faux', 'test');
  await modelRuntime.refresh({ allowNetwork: false });
  async function open(sessionManager: SessionManager) {
    const settingsManager = SettingsManager.inMemory({ retry: { enabled: false } }, { projectTrusted: true });
    const resourceLoader = new DefaultResourceLoader({
      cwd, agentDir, settingsManager, eventBus, noExtensions: true, extensionFactories: [agents], noContextFiles: true, noSkills: true,
    });
    await resourceLoader.reload();
    ({ session: parent } = await createAgentSession({
      cwd, agentDir, sessionManager, settingsManager, resourceLoader, modelRuntime, model: faux.getModel(),
    }));
    await parent.bindExtensions({});
  }
  const manager = SessionManager.create(cwd, sessionDir);
  manager.appendMessage({ role: 'user', content: 'delegate', timestamp: 1 });
  await open(manager);
  async function restart() {
    const file = parent.sessionFile!;
    await close();
    await open(SessionManager.open(file, sessionDir));
    return parent.sessionManager.getBranch().flatMap(e =>
      e.type === 'custom' && e.customType === 'subagents:record' ? [e.data as RecordData] : []).at(-1)!;
  }
  const call = (name: string, args: object) => execute(parent, name, args);
  async function start() {
    const job = await call('agent_run', { subagent_type: 'audit', prompt: 'inspect', description: 'inspect', notify: false });
    expect(job).toMatchObject({ invocation: 1, id: expect.any(String) });
    return (job as { id: string }).id;
  }
  const resume = (id:string) => runAgent(parent, { subagent_type: 'audit', prompt: 'translate', description: 'translate',
    resume:id });
  const charges = () => parent.sessionManager.getEntries().filter(e => e.type === 'usage');
  function busy() {
    let value: boolean | undefined;
    eventBus.emit('bitter-pi:agents:status', (r: { busy: boolean }) => { value = r.busy; });
    return value;
  }
  return { eventBus, profile, get parent() { return parent; }, faux, call, start, resume, restart, charges, busy, read:(id:string,ms?:number)=>collect(parent,id,ms) };
}

function failAfterCharge(tree: SessionManager) {
  const append = tree.appendUsage.bind(tree);
  return vi.spyOn(tree, 'appendUsage').mockImplementationOnce((...args) => {
    append(...args);
    throw Error('usage write uncertain');
  });
}

it('reopens a stopped child at the final tool leaf and attempts every late charge once even after a write error', async () => {
  const { eventBus, parent, faux, start, call, read, restart, resume, charges, busy } = await setup(fileURLToPath(new URL('./fixtures/blocking-tool-ext.mjs', import.meta.url)));
  const phases: string[] = [];
  for (const phase of ['start', 'end', 'idle']) eventBus.on(`bitter-pi:agents:${phase}`, () => {
    eventBus.emit('bitter-pi:agents:status', ({ running }: { running: boolean }) => phases.push(`${phase}:${running}`));
  });
  const entered = Promise.withResolvers<AbortSignal>(), release = Promise.withResolvers<void>();
  vi.stubGlobal(Symbol.for('pi-subagents:test:blocking-tool'), {
    entered: entered.resolve, release: release.promise, completed() {}, usage: tokens(123), extra: tokens(7),
  });
  onTestFinished(() => { release.resolve(); vi.unstubAllGlobals(); });
  faux.setResponses([
    reply(fauxToolCall('blocking_tool', {}), { stopReason: 'toolUse' }),
    ctx => reply(toolResults(ctx, 'blocking_tool').join('')),
  ]);
  const notify = vi.spyOn(console, 'error').mockImplementation(() => {});
  onTestFinished(() => notify.mockRestore());
  const id = await start();
  const signal = await entered.promise;
  const ref={id};
  const { usage } = await read(id, 0) as Pick<RecordData, 'usage'>;
  try {
    expect(usage?.totalTokens).toBeGreaterThan(0);
    expect(charges()).toEqual([]);
    // Let the real five-second stop deadline expire while the tool still holds the turn open.
    await call('stop', ref);
    expect(await read(id)).toMatchObject({ id, state: 'stopped', stopReason: 'caller', settling: true,
      usage, ownUsage: usage });
    expect(charges()).toMatchObject([{ kind: 'subagent', usage }]);
    expect(signal.aborted).toBe(true);
    expect(busy()).toBe(true);
    expect(phases).toEqual(['start:true', 'end:true']);
    failAfterCharge(parent.sessionManager);
  } finally { release.resolve(); }
  await vi.waitFor(async () => {
    const job = await read(id, 0);
    expect(job).toMatchObject({ id, state: 'stopped' });
    expect(job).not.toHaveProperty('settling');
    expect(busy()).toBe(false);
    expect(phases).toEqual(['start:true', 'end:true', 'idle:false']);
  });
  async function history() {
    const { path } = await call('history', ref) as { path: string };
    return readFileSync(path, 'utf8').trim().split('\n').map(line => JSON.parse(line));
  }
  const visible = await history();
  expect(visible.slice(0, 3)).toMatchObject([
    { role: 'user', text: 'inspect' }, { role: 'toolCall', tool: 'blocking_tool' },
    { role: 'toolResult', tool: 'blocking_tool', text: 'blocking tool completed' },
  ]);
  const saved = await restart();
  // Reopen must work via a current checkpoint, not a relaxed branch check.
  expect.soft(saved.sessionLeaf).toBe(SessionManager.open(saved.sessionFile!).getLeafId());
  expect(saved.error).toBeUndefined();
  expect(notify).toHaveBeenCalledExactlyOnceWith(expect.any(String), expect.stringContaining('usage write uncertain'));
  const total = { totalTokens: usage!.totalTokens + 130, cost: { total: usage!.cost.total + 130 } };
  expect(await read(id, 0)).toMatchObject({ id, state: 'stopped', saved: true, stopReason: 'caller',
    usage: total, ownUsage: total });
  expect(charges()).toMatchObject([
    { kind: 'subagent', usage }, { kind: 'subagent', provider: 'extra', usage: tokens(7) },
    { kind: 'subagent', provider: 'faux', usage: tokens(123) },
  ]);
  await expect.soft(history()).resolves.toEqual(visible);
  const resumed = await resume(id) as { error?: string };
  expect(resumed, resumed.error).toMatchObject({ id, state: 'completed', result: 'blocking tool completed' });
  expect(charges()).toHaveLength(4);
  expect(resumed).toMatchObject({ ownUsage: { totalTokens: total.totalTokens + charges()[3].usage.totalTokens } });
}, 15_000);

it('signals the end of late cleanup even when another completion cannot yet be delivered', async () => {
  const { eventBus, parent, faux, start, call, read, charges } = await setup(fileURLToPath(new URL('./fixtures/blocking-tool-ext.mjs', import.meta.url)));
  const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  vi.stubGlobal(Symbol.for('pi-subagents:test:blocking-tool'), {
    entered: () => entered.resolve(), release: release.promise, completed() {}, usage: tokens(31), extra: tokens(9),
  });
  onTestFinished(() => { release.resolve(); vi.unstubAllGlobals(); });
  const idle: unknown[] = [];
  eventBus.on('bitter-pi:agents:idle', () => {
    eventBus.emit('bitter-pi:agents:status', (status: unknown) => idle.push(status));
  });
  faux.setResponses([
    reply(fauxToolCall('blocking_tool', {}), { stopReason: 'toolUse' }), reply('pending'),
  ]);
  await parent.extensionRunner.emit({ type: 'ui_prompt_start', reason: 'ui_prompt', kind: 'confirm' });
  const blocked = await start();
  await entered.promise;
  const ended = Promise.withResolvers<void>();
  eventBus.on('bitter-pi:agents:end', () => ended.resolve());
  const other = await call('agent_run', { subagent_type: 'audit', prompt: 'other', description: 'other' }) as { id: string };
  await ended.promise;
  await call('stop', { id: blocked });
  expect(await read(blocked)).toMatchObject({ state: 'stopped', settling: true });
  expect(idle).toEqual([]);
  const tree = parent.sessionManager, original = tree.getLeafId()!;
  await parent.navigateTree(tree.getBranch()[0].id);
  release.resolve();
  await vi.waitFor(() => expect(idle).toEqual([{ busy: true, running: false }]));
  expect(charges()).toHaveLength(2);
  const { path } = await call('processes', {}) as { path: string };
  expect(existsSync(path)).toBe(true);
  const notify = vi.spyOn(console, 'error').mockImplementation(() => {});
  onTestFinished(() => notify.mockRestore());
  const save = tree.appendCustomEntry.bind(tree);
  const checkpoint = vi.spyOn(tree, 'appendCustomEntry').mockImplementationOnce((...args) => {
    save(...args);
    throw Error('checkpoint write uncertain');
  });
  const append = failAfterCharge(tree);
  await parent.navigateTree(original);
  expect(existsSync(path)).toBe(false); // The shared navigation handler ran through file cleanup.
  expect(notify).toHaveBeenCalledWith(expect.any(String), expect.stringContaining('checkpoint write uncertain'));
  expect(notify).toHaveBeenCalledWith(expect.any(String), expect.stringContaining('usage write uncertain'));
  expect(charges().slice(2)).toMatchObject([
    { kind: 'subagent', provider: 'extra', usage: tokens(9) }, { kind: 'subagent', provider: 'faux', usage: tokens(31) },
  ]);
  const restored = tree.getLeafId()!;
  await parent.navigateTree(tree.getBranch()[0].id);
  await parent.navigateTree(restored);
  expect(checkpoint).toHaveBeenCalledOnce();
  expect(append).toHaveBeenCalledTimes(2);
  expect(await read(other.id)).toMatchObject({ result: 'pending' });
  await parent.extensionRunner.emit({ type: 'ui_prompt_end', reason: 'ui_prompt', kind: 'confirm' });
  expect(idle).toEqual([{ busy: true, running: false }, { busy: false, running: false }]);
}, 15_000);

it('keeps late delegate usage in its finished owner without publishing opted-out charges', async () => {
  const { profile, faux, start, read, restart, charges, busy } = await setup(
    fileURLToPath(new URL('./fixtures/blocking-tool-ext.mjs', import.meta.url)), { reportUsage: false });
  profile('audit', 'extensions: false\nallowed_subagents: leaf');
  profile('leaf', 'extensions: true');
  const entered = Promise.withResolvers<void>(), stopped = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  vi.stubGlobal(Symbol.for('pi-subagents:test:blocking-tool'), {
    entered(signal: AbortSignal) {
      signal.addEventListener('abort', () => stopped.resolve(), { once: true });
      entered.resolve();
    },
    release: release.promise, completed() {}, usage: tokens(19),
  });
  onTestFinished(() => { release.resolve(); vi.unstubAllGlobals(); vi.useRealTimers(); });
  faux.setResponses([
    reply(fauxToolCall('agent_run', { subagent_type: 'leaf', description: 'nested', prompt: 'nested', notify: false }), { stopReason: 'toolUse' }),
    async ctx => {
      await entered.promise;
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      return reply(fauxToolCall('stop', { id: JSON.parse(toolResults(ctx)[0]).id }), { stopReason: 'toolUse' });
    },
    reply(fauxToolCall('blocking_tool', {}), { stopReason: 'toolUse' }), reply('owner done'),
  ]);
  const id = await start();
  await stopped.promise;
  await vi.advanceTimersByTimeAsync(5000);
  vi.useRealTimers();
  const owner = await read(id);
  expect(owner).toMatchObject({ state: 'completed', settling: true, result: 'owner done' });
  release.resolve();
  await vi.waitFor(() => expect(busy()).toBe(false));
  expect(await restart()).toMatchObject({ id, usage: { totalTokens: owner.usage.totalTokens + 19 }, ownUsage: owner.ownUsage });
  expect(charges()).toEqual([]);
});

it('does not deliver pending steering from a stopped request on live resume', async () => {
  const { faux, start, call, read, resume, charges } = await setup();
  const entered = Promise.withResolvers<void>();
  const requests: string[][] = [];
  faux.setResponses([
    async (_, options) => {
      entered.resolve();
      await new Promise(resolve => options!.signal!.addEventListener('abort', resolve, { once: true }));
      return reply('discarded');
    },
    ...Array.from({ length: 2 }, (): FauxResponseFactory => ctx => {
      requests.push(ctx.messages.flatMap(m => m.role === 'user' ? [contentText(m.content)] : []));
      return reply('translated');
    }),
  ]);
  const id = await start();
  await entered.promise;
  const sent = await call('send', { to: id, input: 'audit the logs' }) as { timestamp: number };
  expect(sent).toEqual({id, timestamp: expect.any(Number)});
  const returned = call('wait', { messageFrom: id, timeout_ms: 1000 });
  await call('stop',{id});
  expect(await returned).toMatchObject({ event: 'ready', message: { from: id,
    undelivered: { reason: 'stopped', timestamp: sent.timestamp } } });
  const stopped = await read(id) as Pick<RecordData, 'ownUsage'>;
  expect(stopped).toMatchObject({ id, state: 'stopped', stopReason: 'caller' });
  // The faux provider reports usage even though its aborted reply is discarded.
  expect(stopped.ownUsage?.totalTokens).toBeGreaterThan(0);
  expect(charges()).toMatchObject([{ kind: 'subagent', usage: stopped.ownUsage }]);
  const resumed = await resume(id) as Pick<RecordData, 'ownUsage'>;
  expect(resumed).toMatchObject({ id, state: 'completed', result: 'translated' });
  expect(charges()).toHaveLength(2);
  expect(resumed.ownUsage?.totalTokens).toBe(charges().reduce((sum, e) => sum + e.usage.totalTokens, 0));
  expect(requests).toEqual([['inspect', 'translate']]);
});

it('does not return a letter already submitted to a silent provider', async () => {
  const { faux, start, call, read, resume } = await setup();
  const entered = Promise.withResolvers<string>();
  const marker = 'Approval already delivered';
  faux.setResponses([
    async (ctx, options) => {
      entered.resolve(JSON.stringify(ctx.messages));
      await new Promise(resolve => options!.signal!.addEventListener('abort', resolve, { once: true }));
      return reply('ignored');
    },
    ctx => reply(`Delivery count: ${JSON.stringify(ctx.messages).split(marker).length - 1}`),
  ]);
  const id = await start();
  await call('send', { to: id, input: marker });
  expect(await entered.promise).toContain(marker);
  expect(await read(id, 0)).toMatchObject({ state: 'running', pendingMessages: 0 });
  await call('stop', { id });
  expect(await read(id)).toMatchObject({ state: 'stopped' });
  expect(await call('wait', { timeout_ms: 0 })).toEqual({ event: 'timeout' });
  expect(await resume(id)).toMatchObject({ result: 'Delivery count: 1' });
});

it('a stopped delegate awaiting late tool usage does not hold its supervisor’s answer', async () => {
  const { profile, faux, start, read, busy } = await setup(
    fileURLToPath(new URL('./fixtures/blocking-tool-ext.mjs', import.meta.url)));
  profile('audit', 'extensions: false\nallowed_subagents: lead');
  profile('lead', 'extensions: false\nallowed_subagents: leaf');
  profile('leaf', 'extensions: true');
  const entered = Promise.withResolvers<void>(), stopped = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  vi.stubGlobal(Symbol.for('pi-subagents:test:blocking-tool'), {
    entered(signal: AbortSignal) {
      signal.addEventListener('abort', () => stopped.resolve(), { once: true });
      entered.resolve();
    },
    release: release.promise, completed() {}, usage: tokens(19),
  });
  onTestFinished(() => { release.resolve(); vi.unstubAllGlobals(); vi.useRealTimers(); });
  const launch = (name: string) => reply(fauxToolCall('agent_run', {
    subagent_type: name, description: name, prompt: name, notify: false,
  }), { stopReason: 'toolUse' });
  faux.setResponses([
    launch('lead'), async ctx => {
      await entered.promise;
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      return reply(fauxToolCall('stop', { id: JSON.parse(toolResults(ctx)[0]).id }), { stopReason: 'toolUse' });
    },
    launch('leaf'), reply('lead answer'), reply(fauxToolCall('blocking_tool', {}), { stopReason: 'toolUse' }),
    reply('supervisor answer'),
  ]);
  const id = await start();
  await stopped.promise;
  await vi.advanceTimersByTimeAsync(5000);
  vi.useRealTimers();
  expect(await read(id, 2000)).toMatchObject({ state: 'completed', settling: true, result: 'supervisor answer' });
  release.resolve();
  await vi.waitFor(() => expect(busy()).toBe(false));
});
