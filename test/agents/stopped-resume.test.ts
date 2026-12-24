import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { type FauxResponseFactory, contentText, fauxAssistantMessage as reply, fauxProvider, fauxToolCall } from '@earendil-works/pi-ai';
import {
  type AgentSession, createAgentSession, createEventBus, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager,
} from '@earendil-works/pi-coding-agent';
import { expect, it, onTestFinished, vi } from 'vitest';
import agents from '../../src/agents/index.ts';
import type { RecordData } from '../../src/agents/types.ts';
import { collect, runAgent, execute, project, toolResults } from './helpers/print-mode-runner.ts';

async function setup(extension?: string) {
  const { cwd, agentDir, sessionDir, profile, extensions } = project();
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
  return { eventBus, get parent() { return parent; }, faux, call, start, resume, restart, charges, busy, read:(id:string,ms?:number)=>collect(parent,id,ms) };
}

it('reopens a stopped child at the leaf written when its uncancellable tool finally returned', async () => {
  const { eventBus, faux, start, call, read, restart, resume, charges, busy } = await setup(fileURLToPath(new URL('./fixtures/blocking-tool-ext.mjs', import.meta.url)));
  const phases: string[] = [];
  for (const phase of ['start', 'end', 'idle']) eventBus.on(`bitter-pi:agents:${phase}`, () => {
    eventBus.emit('bitter-pi:agents:status', ({ running }: { running: boolean }) => phases.push(`${phase}:${running}`));
  });
  const entered = Promise.withResolvers<AbortSignal>(), release = Promise.withResolvers<void>();
  vi.stubGlobal(Symbol.for('pi-subagents:test:blocking-tool'), {
    entered: entered.resolve, release: release.promise, completed() {},
  });
  onTestFinished(() => { release.resolve(); vi.unstubAllGlobals(); });
  faux.setResponses([
    reply(fauxToolCall('blocking_tool', {}), { stopReason: 'toolUse' }),
    ctx => reply(toolResults(ctx, 'blocking_tool').join('')),
  ]);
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
  expect(await read(id, 0)).toMatchObject({ id, state: 'stopped', saved: true, stopReason: 'caller',
    usage, ownUsage: usage });
  expect(charges()).toMatchObject([{ kind: 'subagent', usage }]); // The late checkpoint must not charge again.
  await expect.soft(history()).resolves.toEqual(visible);
  const resumed = await resume(id) as { error?: string };
  expect(resumed, resumed.error).toMatchObject({ id, state: 'completed', result: 'blocking tool completed' });
}, 15_000);

it('signals the end of late cleanup even when another completion cannot yet be delivered', async () => {
  const { eventBus, parent, faux, start, call, read } = await setup(fileURLToPath(new URL('./fixtures/blocking-tool-ext.mjs', import.meta.url)));
  const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  vi.stubGlobal(Symbol.for('pi-subagents:test:blocking-tool'), {
    entered: () => entered.resolve(), release: release.promise, completed() {},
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
  release.resolve();
  await vi.waitFor(() => expect(idle).toEqual([{ busy: true, running: false }]));
  expect(await read(other.id)).toMatchObject({ result: 'pending' });
  await parent.extensionRunner.emit({ type: 'ui_prompt_end', reason: 'ui_prompt', kind: 'confirm' });
  expect(idle).toEqual([{ busy: true, running: false }, { busy: false, running: false }]);
}, 15_000);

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
  expect(await call('send', { to: id, input: 'audit the logs' })).toEqual({id});
  await call('stop',{id});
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
