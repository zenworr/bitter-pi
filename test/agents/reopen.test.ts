import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { contentText, createAssistantMessageEventStream, fauxAssistantMessage, fauxProvider, fauxToolCall } from '@earendil-works/pi-ai';
import {
  type AgentSession, type ExtensionAPI, createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager,
} from '@earendil-works/pi-coding-agent';
import { expect, it, onTestFinished, vi } from 'vitest';
import { Agents } from '../../src/agents/agents.ts';
import agents from '../../src/agents/index.ts';
import jobs from '../../extensions/jobs.ts';
import type { Job, RecordData } from '../../src/agents/types.ts';
import { execute, listing, project, tools, toolResults, collect, runAgent, start } from './helpers/print-mode-runner.ts';

const read = (file: string) => readFileSync(file, 'utf8');
const texts = (file: string) => read(file).trim().split('\n').map(line => JSON.parse(line).text);
const user = (sm: SessionManager, content: string) => sm.appendMessage({ role: 'user', content, timestamp: 1 });

// Only the child talks to the scripted provider. Drive the real parent extension's registered tools.
async function setup(settings = {}, before?: (pi: ExtensionAPI) => void, after?: (pi: ExtensionAPI) => void) {
  const { cwd, agentDir, sessionDir, profile, extensions } = project(settings);
  const previous = process.cwd();
  let parent: AgentSession;
  async function close() {
    await parent.extensionRunner.emit({ type: 'session_shutdown', reason: 'quit' });
    parent.dispose();
  }
  onTestFinished(async () => {
    try { if (parent) await close(); }
    finally { process.chdir(previous); vi.unstubAllEnvs(); }
  });
  process.chdir(cwd);
  vi.stubEnv('HOME', agentDir).stubEnv('PI_CODING_AGENT_DIR', agentDir).stubEnv('PI_CODING_AGENT_SESSION_DIR', sessionDir).stubEnv('PI_OFFLINE', '1');
  const configure = (model = 'reviewer', extension?: string) => {
    if (extension) extensions(extension);
    profile('audit', `model: [faux/${model}]\ntools: read\nextensions: ${!!extension}\nskills: false`);
  };
  configure();
  const faux = fauxProvider({ models: [{ id: 'parent' }, { id: 'reviewer', reasoning: true }, { id: 'second', reasoning: true }] });
  const modelRuntime = await ModelRuntime.create({ refreshOnCreate: false, modelsPath: null });
  modelRuntime.registerNativeProvider(faux.provider);
  await modelRuntime.setRuntimeApiKey('faux', 'test');
  await modelRuntime.refresh({ allowNetwork: false }); // populate the registry's synchronous availability snapshot
  async function open(sessionManager: SessionManager) {
    const settingsManager = SettingsManager.inMemory({}, { projectTrusted: true });
    const resourceLoader = new DefaultResourceLoader({
      cwd, agentDir, settingsManager, noExtensions: true, extensionFactories: [before, agents, after].filter(x => x !== undefined), noContextFiles: true, noSkills: true,
    });
    await resourceLoader.reload();
    ({ session: parent } = await createAgentSession({
      cwd, agentDir, sessionManager, settingsManager, resourceLoader, modelRuntime, model: faux.getModel(),
    }));
    await parent.bindExtensions({});
  }
  const sm = SessionManager.create(cwd, sessionDir);
  user(sm, 'original parent');
  await open(sm);
  async function restart(next?: SessionManager) {
    const file = parent.sessionFile!;
    await close();
    await open(next ?? SessionManager.open(file, sessionDir));
  }
  const call = (name: string, args: object) => parent.getToolDefinition(name)!.execute(
    'test', args, undefined, undefined, parent.extensionRunner.createToolContext('test', undefined));
  const agent = async (prompt = 'first task', resume?: string, options: { inherit_context?: boolean; isolated?: boolean } = {}) => {
    const data=await runAgent(parent, { prompt,description:prompt,...options,
      ...(resume ? {resume,subagent_type:'Plan'}
        : {name:'review',subagent_type:'audit',thinking:'high'}) });
    if (!resume) expect(data.state,data.error).toBe('completed');
    return data;
  };
  const result=(id:string)=>collect(parent,id);
  const history=async (id:string)=>((await call('history',{id})).structuredContent as {path:string}).path;
  const rows=async()=>listing((await call('processes',{})).structuredContent).filter(r=>r.kind==='agent');
  const records = () => parent.sessionManager.getBranch().flatMap(e =>
    e.type === 'custom' && e.customType === 'subagents:record' ? [e.data as RecordData] : []);
  const saved = () => records().at(-1)!;
  const charges = () => parent.sessionManager.getEntries().filter(e => e.type === 'usage');
  faux.setResponses(['answer one', 'answer two', 'answer three'].map(text => fauxAssistantMessage(text)));
  return {agent,result,history,rows, restart, records, saved, charges, configure, faux, cwd, sessionDir, profile, call, get parent() { return parent; } };
}

it('rechecks only a known, unlisted model on launch, warm resume and reopening', async () => {
  const t = await setup();
  const rt = t.parent.modelRuntime;
  let online = false, allowed = false;
  await rt.removeRuntimeApiKey('faux');
  rt.registerNativeProvider({ ...t.faux.provider,
    auth: { apiKey: { ...t.faux.provider.auth!.apiKey!, check: async () => online ? { type: 'oauth', source: 'test' } : undefined } },
    filterModels: models => models.filter(m => allowed || m.id !== 'reviewer') });
  await rt.refresh({ allowNetwork: false });
  expect(rt.hasConfiguredAuth('faux')).toBe(false);
  const lookup = vi.spyOn(rt, 'getAvailable');
  const args = { subagent_type: 'audit', prompt: 'check', description: 'check' };
  await expect(start(t.parent, args)).rejects.toThrow(/not available.*faux\/reviewer/);
  online = true; // Sign-in recovered but the provider still filters out the reviewer.
  await expect(start(t.parent, args)).rejects.toThrow(/not available.*faux\/reviewer/);
  expect(t.records()).toEqual([]);
  expect(t.faux.state.callCount).toBe(0);
  allowed = true;
  const { id } = await t.agent();
  expect(await t.agent('warm', id)).toMatchObject({ result: 'answer two', model: 'faux/reviewer' });
  await t.restart();
  expect(await t.agent('cold', id)).toMatchObject({ result: 'answer three', model: 'faux/reviewer' });
  expect(lookup.mock.calls.map(([provider]) => provider)).toEqual(Array(5).fill('faux'));
  await rt.refresh({ allowNetwork: false });
  t.faux.setResponses([fauxAssistantMessage('cached')]);
  expect(await t.agent()).toMatchObject({ result: 'cached' });
  expect(lookup).toHaveBeenCalledTimes(5);
});

it('does not admit an agent after cancellation during a live model check', async () => {
  const t = await setup();
  const rt = t.parent.modelRuntime;
  rt.registerNativeProvider({ ...t.faux.provider, filterModels: models => models.filter(m => m.id !== 'reviewer') });
  await rt.refresh({ allowNetwork: false });
  const controller = new AbortController();
  vi.spyOn(rt, 'getAvailable').mockImplementationOnce(async (provider, options) => {
    expect(provider).toBe('faux');
    expect(options?.signal).toBe(controller.signal);
    controller.abort();
    return [t.faux.getModel('reviewer')];
  });
  await expect(execute(t.parent, 'agent_run', { subagent_type: 'audit', prompt: 'check', description: 'check' },
    controller.signal)).rejects.toMatchObject({ name: 'AbortError' });
  expect(t.records()).toEqual([]);
  expect(t.faux.state.callCount).toBe(0);
});

function trackJobs() {
  const spawn = vi.spyOn(Agents.prototype, 'spawn');
  onTestFinished(() => spawn.mockRestore());
  return () => spawn.mock.results.at(-1)!.value as Job;
}

it.each(['revised', 'blank', 'error'])('keeps earlier complete answers separate after /agents mail: %s', async final => {
  const t = await setup();
  const spawn = vi.spyOn(Agents.prototype, 'spawn');
  onTestFinished(() => spawn.mockRestore());
  const send = (input: string) => {
    const app = spawn.mock.contexts[0] as Agents;
    expect(app.steer(spawn.mock.results[0].value, input)).toBe(true);
  };
  const first = '{"revision":1}', second = '{"revision":2}';
  t.faux.setResponses([
    () => { send('revise'); return fauxAssistantMessage(first); },
    ctx => {
      expect(JSON.stringify(ctx.messages.at(-1))).toContain('revise');
      send('finalize');
      return fauxAssistantMessage(second);
    },
    ctx => {
      expect(JSON.stringify(ctx.messages.at(-1))).toContain('finalize');
      return final === 'error' ? fauxAssistantMessage([], { stopReason: 'error', errorMessage: 'invalid request' })
        : fauxAssistantMessage(final === 'blank' ? [] : '{"revision":3}');
    },
    fauxAssistantMessage('fresh'),
  ]);
  const r = await runAgent(t.parent, { subagent_type: 'audit', description: 'review', prompt: 'first' });
  expect(r.earlierAnswers).toEqual([first, second]);
  if (final === 'revised') {
    expect(r.state).toBe('completed');
    expect(JSON.parse(r.result)).toEqual({ revision: 3 });
  } else {
    expect(r.state).toBe('error');
    expect(r.error).toMatch(final === 'blank' ? /without a final answer/ : /invalid request/);
    expect(r.result).toBeUndefined();
  }
  await t.restart();
  expect(await t.result(r.id)).toMatchObject({ earlierAnswers: [first, second], state: r.state, saved: true });
  expect(await t.agent('next', r.id)).not.toHaveProperty('earlierAnswers');
});

it('does not promote a complete answer when cancelled during compaction before the next turn', async () => {
  const t = await setup(), current = trackJobs();
  t.faux.setResponses([async () => {
    const child = current().session!;
    vi.spyOn(child.settingsManager, 'getCompactionSettings').mockReturnValue({
      enabled: true, reserveTokens: child.model!.contextWindow, keepRecentTokens: 1,
    });
    await t.call('send', { to: current().id, input: 'revise' });
    return fauxAssistantMessage('earlier report');
  }, async () => {
    await t.call('stop', { id: current().id });
    return fauxAssistantMessage('unused');
  }]);
  const r = await runAgent(t.parent, { subagent_type: 'audit', description: 'review', prompt: 'first' });
  expect(r).toMatchObject({ state: 'stopped', earlierAnswers: ['earlier report'] });
  expect(r.result).toBeUndefined();
});

it.each(['profile', 'settings'])('honors a new %s persistence opt-out without changing the saved child', async source => {
  const t = await setup();
  const { id } = await t.agent();
  const file = t.saved().sessionFile!, original = read(file), dir = dirname(file), files = readdirSync(dir);
  if (source === 'profile') {
    t.profile('audit', 'model: [faux/reviewer]\ntools: read\nextensions: false\nskills: false\npersist_session: false');
    await expect(t.agent('warm task', id)).rejects.toThrow(/Transcript saving is now off.*may still save answers.*Reloading stops running agents and jobs/);
    expect(t.faux.state.callCount).toBe(1);
    expect(read(file)).toBe(original);
  } else writeFileSync(join(t.cwd, '.pi', 'subagents.json'), JSON.stringify({ rememberAgents: false }));
  await t.restart();
  expect(await t.agent('in memory', id)).toMatchObject({ result: 'answer two' });
  expect(t.saved().sessionFile).toBeUndefined();
  expect(await t.agent('again', id)).toMatchObject({ result: 'answer three' });
  expect(texts(await t.history(id))).toEqual(['first task', 'answer one', 'in memory', 'answer two', 'again', 'answer three']);
  expect(read(file)).toBe(original);
  expect(readdirSync(dir)).toEqual(files);
});

it('honors explicit child saving on cold resume only with a saved parent', async () => {
  const t = await setup({ rememberAgents: false });
  t.profile('audit', 'persist_session: true\nextensions: false');
  const { id } = await t.agent();
  const original = t.saved().sessionFile!;
  await t.restart();
  expect(await t.agent('copy', id)).toMatchObject({ result: 'answer two' });
  const file = t.saved().sessionFile!, bytes = read(file);
  expect(file).not.toBe(original);
  await t.restart(SessionManager.inMemory(t.cwd, { parentSession: t.parent.sessionFile }, t.parent.sessionManager.getBranch()));
  expect(await t.agent('in memory', id)).toMatchObject({ result: 'answer three' });
  expect(t.saved().sessionFile).toBeUndefined();
  expect(read(file)).toBe(bytes);
});

it('keeps the only copy of a memory-only child past ten minutes without saving it', async () => {
  const t = await setup({ rememberAgents: false }), current = trackJobs();
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  try {
    const { id } = await t.agent();
    const child = current().session;
    expect(child!.sessionFile).toBeUndefined();
    expect(t.saved().sessionFile).toBeUndefined();
    await vi.advanceTimersByTimeAsync(660_000);
    expect(await t.agent('resume', id)).toMatchObject({ state: 'completed', result: 'answer two' });
    expect(current().session).toBe(child);
  } finally { vi.useRealTimers(); }
});

it.each([false, true])('refreshes once after queue promotion, before preflight finishes (final save throws: %s)', async fail => {
  const t = await setup({ maxConcurrent: 1 });
  const spawn = vi.spyOn(Agents.prototype, 'spawn');
  onTestFinished(() => spawn.mockRestore());
  const launch = (prompt: string) => t.call('agent_run', { prompt, description: prompt, subagent_type: 'audit', notify: false });
  const calls = [launch('first'), launch('second')];
  const app = spawn.mock.contexts[0] as Agents;
  const [first, second] = app.jobs.values();
  const gate=Promise.withResolvers<void>(),ready=Promise.withResolvers<void>();
  t.faux.setResponses([async()=>{ready.resolve();await gate.promise;return fauxAssistantMessage('first')},fauxAssistantMessage('second')]);
  await ready.promise;
  expect(second.status).toBe('queued');
  if (fail) vi.spyOn(app.records, 'save').mockImplementationOnce(() => { throw Error('final save failed'); });
  const frames: string[][] = [];
  app.refresh = () => { frames.push(app.running().map(j => j.status)); };
  gate.resolve();
  await first.done;
  expect(first.status).toBe(fail ? 'error' : 'completed');
  if (fail) expect(first.error).toBe('final save failed');
  expect(second.session).toBeUndefined();
  expect(frames).toEqual([['running']]);
  await Promise.all([...calls,second.done]);
  expect(frames.at(-1)).toEqual([]);
});

it('resets private roster counters on warm and cold resumes but preserves lifetime totals', async () => {
  const t = await setup(), current = trackJobs();
  t.faux.setResponses([
    fauxAssistantMessage(fauxToolCall('read', { path: '.pi/subagents.json' }), { stopReason: 'toolUse' }),
    fauxAssistantMessage('first'), fauxAssistantMessage('second'),
    fauxAssistantMessage(fauxToolCall('read', { path: '.pi/subagents.json' }), { stopReason: 'toolUse' }),
    fauxAssistantMessage('third'),
  ]);
  const { id } = await t.agent();
  const first = current();
  expect(first).toMatchObject({ turns: 2, runTools: 1, toolUses: 1, runTokens: first.ownUsage!.totalTokens });
  expect(first.contextPercent).toBeLessThan(first.runTokens! / first.model!.contextWindow * 100);
  const result = await t.agent('again', id);
  const next = current();
  expect(next.session).toBe(first.session);
  expect(next).toMatchObject({ turns: 1, runTools: 0, toolUses: 1, status: 'completed' });
  expect(next.runTokens).toBeGreaterThan(0);
  expect(next.usage!.totalTokens).toBe(first.runTokens! + next.runTokens!);
  expect(next.contextPercent).toBe(next.runTokens! / next.model!.contextWindow * 100);
  expect(t.saved().toolUses).toBe(1);
  await t.restart();
  expect(await t.result(id)).toMatchObject({ saved: true, toolUses: 1, usage: next.usage });
  expect(await t.agent('cold', id)).toMatchObject({ result: 'third', toolUses: 2 });
  const cold = current();
  expect(cold).toMatchObject({ turns: 2, runTools: 1, toolUses: 2 });
  expect(cold.usage!.totalTokens).toBe(next.usage!.totalTokens + cold.runTokens!);
  expect(t.saved().toolUses).toBe(2);
  for (const key of ['runTools', 'runTokens', 'contextPercent']) {
    expect(result).not.toHaveProperty(key);
    expect(t.saved()).not.toHaveProperty(key);
  }
});

it('keeps own and inclusive lifetime usage through warm and cold resumes, charging only each invocation', async () => {
  const t = await setup(), current = trackJobs();
  const model = fauxProvider({ provider: 'metered', models: [{ id: 'reviewer' }] }).getModel();
  const profile = 'model: metered/reviewer\ntools: read\nextensions: false\nskills: false';
  t.profile('audit', profile + '\nallowed_subagents: leaf');
  t.profile('leaf', profile);
  // Powers of two identify each response even when parent and leaf share a model.
  const usage = (n: number) => ({ input: n, output: 2 * n, cacheRead: 3 * n, cacheWrite: 4 * n, totalTokens: 10 * n,
    cost: { input: n / 1024, output: n / 512, cacheRead: n / 256, cacheWrite: n / 128, total: 15 * n / 1024 } });
  const replies = [fauxToolCall('agent_run', { subagent_type: 'leaf', description: 'inspect', prompt: 'inspect', notify: false }),
    'first answer', 'leaf answer', 'warm answer', 'cold answer'];
  const counts: number[] = [];
  t.parent.modelRuntime.registerProvider(model.provider, {
    api: model.api, apiKey: 'offline', baseUrl: model.baseUrl, models: [model],
    streamSimple() {
      const i = counts.length;
      counts.push(t.charges().length);
      const reason = i === 0 ? 'toolUse' : 'stop';
      const message = { ...fauxAssistantMessage(replies[i], { stopReason: reason }), usage: usage([1,4,2,8,16][i]),
        api: model.api, provider: model.provider, model: model.id };
      const stream = createAssistantMessageEventStream();
      stream.push({ type: 'start', partial: message });
      stream.push({ type: 'done', reason, message });
      stream.end();
      return stream;
    },
  });
  const totals = (own: number) => ({ ownUsage: usage(own), usage: usage(own + 2) });
  const first = await t.agent();
  expect(first).toMatchObject({ result: 'first answer', ...totals(5) });
  const { id } = first;
  const fetched=await t.call('wait',{completionOf:id});
  expect(fetched.structuredContent).toMatchObject({results:[totals(5)]});
  expect(fetched).not.toHaveProperty('usage');
  expect(await t.agent('warm', id)).toMatchObject({ result: 'warm answer', ...totals(13) });
  expect(current().runTokens).toBe(usage(8).totalTokens);
  expect(t.saved()).toMatchObject(totals(13));
  expect(t.records().filter(r => r.status === 'running').at(-1)).toMatchObject(totals(5));
  await t.restart();
  expect(await t.result(id)).toMatchObject({ saved: true, ...totals(13) });
  expect(await t.agent('cold', id)).toMatchObject({ result: 'cold answer', ...totals(29) });
  expect(current().runTokens).toBe(usage(16).totalTokens);
  expect(t.records().filter(r => r.status === 'completed')).toMatchObject([totals(5), totals(13), totals(29)]);
  // A quiet leaf settles after the parent has returned its own answer.
  expect(counts).toEqual([0, 0, 0, 2, 3]);
  expect(t.charges()).toMatchObject([2, 5, 8, 16].map(n => ({ kind: 'subagent', provider: 'metered', model: 'reviewer', usage: usage(n) })));
});

it('resumes a legacy record without inventing totals or charging for its existing transcript', async () => {
  const t = await setup({ reportUsage: false });
  const { id } = await t.agent();
  t.parent.sessionManager.appendCustomEntry('subagents:record', { ...t.saved(), usage: undefined, ownUsage: undefined, toolUses: undefined });
  writeFileSync(join(t.cwd, '.pi/subagents.json'), '{}');
  await t.restart();
  const legacy = await t.result(id);
  expect(legacy).toMatchObject({ id, saved: true, result: 'answer one' });
  expect(legacy).not.toHaveProperty('usage');
  expect(legacy).not.toHaveProperty('ownUsage');
  expect(legacy).not.toHaveProperty('toolUses');
  expect(t.charges()).toEqual([]);
  const resumed = await t.agent('continue', id);
  const messages = SessionManager.open(t.saved().sessionFile!).getBranch().flatMap(e =>
    e.type === 'message' && e.message.role === 'assistant' ? [e.message.usage] : []);
  expect(messages).toHaveLength(2);
  const usage = messages[1];
  expect(resumed).toMatchObject({ id, result: 'answer two', usage, ownUsage: usage, toolUses: 0 });
  expect(t.saved()).toMatchObject({ usage, ownUsage: usage });
  expect(t.charges()).toMatchObject([{ kind: 'subagent', usage }]);
});

it('reports the model and effort a child selects before its first request, including after reload', async () => {
  const t = await setup();
  const file = join(t.cwd, 'select.ts');
  writeFileSync(file, `export default pi => pi.on('before_agent_start', async (_, ctx) => {
    await pi.setModel(ctx.modelRegistry.find('faux', 'reviewer'));
    pi.setThinkingLevel('high');
  });`);
  t.configure('reviewer', file);
  t.profile('audit', 'extensions: true\ntools: read');
  const { id } = await start(t.parent, { subagent_type: 'audit', description: 'test', prompt: 'test', thinking: 'off' });
  const expected = { model: 'faux/reviewer', thinking: 'high' };
  expect(await t.result(id)).toMatchObject(expected);
  expect(t.charges()).toMatchObject([{ provider: 'faux', model: 'reviewer' }]);
  await t.restart();
  expect(await t.result(id)).toMatchObject({ ...expected, saved: true });
});

it.each(['warm', 'cold'])('changes model and effort independently on a %s resume and keeps both across restart', async mode => {
  const t = await setup(), current = trackJobs();
  t.profile('audit', 'extensions: false');
  const requests: unknown[] = [];
  t.faux.setResponses(Array.from({ length: 7 }, () => (ctx, options, _, model) => {
    requests.push([model.id, options?.reasoning, ctx.messages.filter(m => m.role === 'assistant').length]);
    return fauxAssistantMessage('answer');
  }));
  const { id } = await runAgent(t.parent, { subagent_type: 'audit', prompt: 'first', description: 'test',
    model: 'faux/reviewer', thinking: 'high' });
  const first = current().session, original = read(t.saved().sessionFile!);
  async function resume(options = {}) {
    const result = await runAgent(t.parent, { resume: id, prompt: 'continue', description: 'test', ...options });
    expect(result, result.error).toMatchObject({ state: 'completed', id });
    expect(t.parent.model?.id).toBe('parent');
    expect(t.parent.thinkingLevel).toBe('off');
    if (mode === 'cold') await t.restart();
  }
  if (mode === 'cold') await t.restart();
  const before = t.records();
  await expect(start(t.parent, { resume: id, prompt: 'bad', description: 'test', model: 'faux/missing' })).rejects.toThrow('Model not found');
  expect(t.records()).toEqual(before);
  await resume({ model: 'faux/second', thinking: 'low' });
  expect(current().session === first).toBe(mode === 'warm');
  if (mode === 'cold') expect(read(first!.sessionFile!)).toBe(original);
  await resume({ model: 'faux/reviewer' });
  await resume({ thinking: 'medium' });
  if (mode === 'warm') await t.restart();
  await resume();
  await resume({ model: 'faux/parent' }); // Non-reasoning; Pi clamps the effort to off.
  await resume({ model: 'faux/second' });
  expect(requests).toEqual([
    ['reviewer', 'high', 0], ['second', 'low', 1], ['reviewer', 'low', 2], ['reviewer', 'medium', 3], ['reviewer', 'medium', 4],
    ['parent', undefined, 5], ['second', undefined, 6],
  ]);
});

it('accepts an explicit resume on the model now pinned by the profile', async () => {
  const t = await setup();
  const { id } = await t.agent();
  t.profile('audit', 'model: faux/second\nextensions: false');
  await t.restart();
  expect(await runAgent(t.parent, { resume: id, model: 'faux/second', prompt: 'continue', description: 'test' }))
    .toMatchObject({ state: 'completed', model: 'faux/second', result: 'answer two' });
});

it.each([true, false])('stopping a resume before setup reports only applied settings (queued: %s)', async queued => {
  const t = await setup({ maxConcurrent: 1 });
  t.configure('reviewer, faux/second');
  const { id } = await t.agent();
  const release = Promise.withResolvers<void>();
  t.faux.setResponses([async () => { await release.promise; return fauxAssistantMessage('ready'); }, fauxAssistantMessage('resumed')]);
  const other = queued && await start(t.parent, { subagent_type: 'audit', prompt: 'block', description: 'block' });
  try {
    const receipt = await start(t.parent, { resume: id, model: 'faux/second', thinking: 'low', prompt: 'resume', description: 'test' });
    expect(receipt).toMatchObject({ state: queued ? 'queued' : 'running' });
    await t.call('stop', { id });
    expect(await t.result(id)).toMatchObject({ state: 'stopped', model: 'faux/reviewer', thinking: 'high' });
    expect(t.saved()).toMatchObject({ id, modelId: 'faux/reviewer', thinking: 'high' });
  } finally { release.resolve(); }
  if (other) await t.result(other.id);
  expect(await t.agent('follow up', id)).toMatchObject({ model: 'faux/reviewer', thinking: 'high', result: queued ? 'resumed' : 'ready' });
});

it('reopens on an allowed alternative when the original model disappears', async () => {
  const t = await setup();
  t.configure('reviewer, faux/second');
  const { id } = await t.agent();
  await t.restart();
  const reduced = fauxProvider({ models: [{ id: 'parent' }, { id: 'second', reasoning: true }] });
  t.parent.modelRuntime.registerNativeProvider(reduced.provider);
  await t.parent.modelRuntime.refresh({ allowNetwork: false });
  const args = { resume: id, description: 'retry', prompt: 'continue' };
  await expect(start(t.parent, { ...args, model: 'faux/parent' })).rejects.toThrow('not allowed');
  reduced.setResponses([(_, options, _state, model) => fauxAssistantMessage(`${model.id}:${options?.reasoning}`)]);
  expect(await runAgent(t.parent, { ...args, model: 'faux/second' })).toMatchObject({ invocation: 2, result: 'second:high' });
});

it('applies the current thinking pin after binding and on warm and cold resumes, with Pi clamping', async () => {
  const t = await setup();
  const file = join(t.cwd, 'bind.ts');
  writeFileSync(file, `export default pi => pi.on('session_start', () => { pi.setThinkingLevel('off'); });`);
  t.configure('reviewer', file);
  const pin = (level: string) => t.profile('audit', `model: faux/reviewer\nextensions: true\nthinking: ${level}`);
  const requests: unknown[] = [];
  t.faux.setResponses(['a', 'b', 'c'].map(text => (_, options, _state, model) => {
    requests.push([model.id, options?.reasoning]);
    return fauxAssistantMessage(text);
  }));
  pin('low');
  const { id } = await t.agent();
  const resume = () => runAgent(t.parent, { resume: id, description: 'retry', prompt: 'continue', model: 'faux/second', thinking: 'off' });
  pin('medium');
  expect(await resume()).toMatchObject({ thinking: 'medium', result: 'b' });
  pin('max');
  await t.restart();
  expect(await resume()).toMatchObject({ thinking: 'high', result: 'c' });
  expect(requests).toEqual([['reviewer', 'low'], ['reviewer', 'medium'], ['reviewer', 'high']]);
});

it.each(['before_agent_start', 'tool_result'])('blocks a thinking override in %s without a model pin', async event => {
  const t = await setup();
  const file = join(t.cwd, 'override.ts');
  writeFileSync(file, `export default pi => pi.on('${event}', () => { pi.setThinkingLevel('high'); });`);
  t.configure('reviewer', file);
  t.profile('audit', 'thinking: low\nextensions: true\ntools: read');
  const requests: unknown[] = [];
  t.faux.setResponses([(_, options) => {
    requests.push(options?.reasoning);
    return fauxAssistantMessage(fauxToolCall('read', { path: file }));
  }, (_, options) => { requests.push(options?.reasoning); return fauxAssistantMessage('unexpected'); }]);
  const result = await runAgent(t.parent, { subagent_type: 'audit', model: 'faux/reviewer', prompt: 'task', description: 'task' });
  expect(requests).toEqual(event === 'tool_result' ? ['low'] : []);
  expect(result).toMatchObject({ state: 'error', error: expect.stringMatching(/thinking/i) });
});

it('rejects a virtual route overriding pinned thinking before a physical request', async () => {
  const t = await setup();
  const model = t.parent.modelRuntime.getPhysicalModel('faux', 'reviewer')!;
  t.parent.modelRuntime.registerVirtualModel({ provider: 'faux', id: 'router', name: 'Router', thinkingLevels: ['low', 'high'],
    route: () => ({ model, thinkingLevel: 'high' }) });
  t.profile('audit', 'model: faux/router\nthinking: low\nextensions: false');
  const result = await runAgent(t.parent, { subagent_type: 'audit', prompt: 'task', description: 'task' });
  expect(result).toMatchObject({ state: 'error', error: expect.stringMatching(/thinking/i) });
  expect(t.faux.state.callCount).toBe(0);
});

it.each([
  { selection: 'pinned', level: 'high', accepted: true },
  { selection: 'pinned', level: 'low', accepted: false },
  { selection: 'inherited', level: 'high', accepted: true },
  { selection: 'inherited', level: 'low', accepted: false },
] as const)('checks the physical effort behind a $selection router without levels: high pin, $level route', async ({ selection, level, accepted }) => {
  const t = await setup(), runtime = t.parent.modelRuntime;
  const model = runtime.getPhysicalModel('faux', 'reviewer')!;
  runtime.registerVirtualModel({ provider: 'faux', id: 'router', name: 'Router', route: () => ({ model, thinkingLevel: level }) });
  if (selection === 'inherited') await t.parent.setModel(runtime.getModel('faux', 'router')!);
  t.profile('audit', `${selection === 'pinned' ? 'model: faux/router\n' : ''}thinking: high\nextensions: false`);
  const requests: unknown[] = [];
  t.faux.setResponses([(_, options, _state, physical) => {
    requests.push([physical.id, options?.reasoning]);
    return fauxAssistantMessage('routed');
  }]);
  const result = await runAgent(t.parent, { subagent_type: 'audit', prompt: 'task', description: 'task' });
  expect(result).toMatchObject(accepted ? { state: 'completed', result: 'routed', model: 'faux/router' }
    : { state: 'error', error: expect.stringContaining('routed to a different thinking level') });
  expect(requests).toEqual(accepted ? [['reviewer', 'high']] : []);
});

it('uses the physical context window behind a virtual selection', async () => {
  const t = await setup(), current = trackJobs();
  const model = t.parent.modelRuntime.getPhysicalModel('faux', 'reviewer')!;
  t.parent.modelRuntime.registerVirtualModel({ provider: 'faux', id: 'router', name: 'Router',
    route: () => ({ model, thinkingLevel: 'off' }) });
  t.profile('audit', 'model: faux/router\nextensions: false');
  await t.agent();
  expect(current().contextPercent).toBe(current().runTokens! / model.contextWindow * 100);
  expect(t.charges()).toMatchObject([{ kind: 'subagent', provider: 'faux', model: 'reviewer' }]);
});

it('forgets pre-compaction context without clearing invocation usage', async () => {
  const t = await setup(), current = trackJobs();
  let before: number | undefined;
  t.faux.setResponses([() => {
    const session = current().session!;
    vi.spyOn(session.settingsManager, 'getCompactionSettings').mockReturnValue({
      enabled: true, reserveTokens: session.model!.contextWindow, keepRecentTokens: 1,
    });
    return fauxAssistantMessage('answer');
  }, () => {
    before = current().contextPercent;
    return fauxAssistantMessage('summary');
  }]);
  await t.agent();
  expect(before).toBeGreaterThan(0);
  expect(current().contextPercent).toBeUndefined();
  expect(current().runTokens).toBeGreaterThan(0);
});

it('discovers the latest visible root per ID across eviction, without widening child ownership', async () => {
  const t = await setup();
  const spawn = vi.spyOn(Agents.prototype, 'spawn');
  onTestFinished(() => spawn.mockRestore());
  const first = await t.agent();
  const app = spawn.mock.contexts[0] as Agents;
  await t.agent('follow-up', first.id);
  const checkpoint = t.parent.sessionManager.getLeafId()!;
  app.evict(true);
  expect(app.jobs.size).toBe(0);
  expect(await t.rows()).toMatchObject([{ id: first.id, result: 'answer two' }]);
  user(t.parent.sessionManager, 'another branch');
  t.profile('audit', 'extensions: false\nallowed_subagents: leaf');
  t.profile('leaf', 'extensions: false');
  t.faux.setResponses([
    fauxAssistantMessage(fauxToolCall('agent_run', { subagent_type: 'leaf', description: 'nested', prompt: 'nested', notify: false }),
      {stopReason:'toolUse'}), fauxAssistantMessage('parent'),fauxAssistantMessage('child'),
  ]);
  const second = await t.agent('delegate');
  const parent = app.jobs.get(second.id)!;
  expect([...app.jobs.values()].filter(j => !j.owner)).toEqual([parent]);
  expect(await t.rows()).toHaveLength(2);
  expect((await t.rows()).find(j=>j.id===second.id)).toMatchObject({result:'parent'});
  expect([...app.rows(parent.lineage)]).toMatchObject([{result:'child'}]);
  parent.completedAt = Date.now() - 660_000;
  app.evict();
  t.faux.setResponses([fauxAssistantMessage('resumed')]);
  expect(await t.agent('resume', second.id)).toMatchObject({ result: 'resumed' });
  const resumed = app.jobs.get(second.id)!;
  expect([...app.rows(resumed.lineage)]).toMatchObject([{result:'child'}]);
  expect(resumed.session).toBe(parent.session);
  await t.parent.navigateTree(checkpoint);
  expect(await t.rows()).toMatchObject([{ id: first.id, result: 'answer two' }]);
});

it.skipIf(process.platform === 'win32')('can stop a failed lead’s remaining Bash job after the normal expiry time', async () => {
  const t = await setup({}, undefined, jobs);
  t.profile('audit', 'extensions: true');
  const spawn = vi.spyOn(Agents.prototype, 'spawn');
  onTestFinished(() => spawn.mockRestore());
  let job = '';
  t.faux.setResponses([
    fauxAssistantMessage(fauxToolCall('job_run', { command: 'sleep 45' }), { stopReason: 'toolUse' }),
    ctx => {
      job = JSON.parse(toolResults(ctx, 'job_run')[0]).id;
      return fauxAssistantMessage([], { stopReason: 'error', errorMessage: 'invalid request' });
    },
  ]);
  const lead = await runAgent(t.parent, { subagent_type: 'audit', description: 'review', prompt: 'review' });
  expect(lead).toMatchObject({ state: 'error', pendingMessages: 0 });
  const app = spawn.mock.contexts[0] as Agents;
  const failed = app.jobs.get(lead.id)!;
  expect(failed.sessionFile).toBeTruthy();
  failed.completedAt = Date.now() - 660_000;
  app.evict();
  await t.call('stop', { id: lead.id });
  expect(await collect(t.parent, job, 2000)).toMatchObject({ state: 'finished', reason: 'cancelled' });
  app.evict();
  expect(app.jobs.size).toBe(0);
});

it('keeps a persisted worker collectable while its completion notice waits for a warm resume', async () => {
  const t = await setup();
  const spawn = vi.spyOn(Agents.prototype, 'spawn');
  onTestFinished(() => spawn.mockRestore());
  t.profile('audit', 'extensions: false\nallowed_subagents: leaf');
  t.profile('leaf', 'extensions: false\npersist_session: true');
  const finish = Promise.withResolvers<void>();
  onTestFinished(() => finish.resolve());
  t.faux.setResponses([
    fauxAssistantMessage(fauxToolCall('agent_run', { subagent_type: 'leaf', description: 'work', prompt: 'work' }), { stopReason: 'toolUse' }),
    fauxAssistantMessage([], { stopReason: 'error', errorMessage: 'invalid request' }),
    async () => { await finish.promise; return fauxAssistantMessage('done'); },
    fauxAssistantMessage('resumed'),
  ]);
  const lead = await runAgent(t.parent, { subagent_type: 'audit', description: 'review', prompt: 'review' });
  const app = spawn.mock.contexts[0] as Agents;
  const [child] = app.jobs.get(lead.id)!.delegates;
  finish.resolve();
  await child.done;
  expect(child.sessionFile).toBeTruthy();
  app.jobs.get(lead.id)!.completedAt = Date.now() - 660_000;
  app.evict();
  expect(await t.rows()).toMatchObject([{ pendingMessages: 1 }, { id: child.id }]);
  expect(await t.result(child.id)).toMatchObject({ result: 'done' });
  expect(await t.agent('resume', lead.id)).toMatchObject({ result: 'resumed' });
  expect([...app.rows(app.jobs.get(lead.id)!.lineage)]).toMatchObject([{ id: child.id, result: 'done' }]);
});

it('never exports the previous branch from an earlier navigation handler', async () => {
  let before, during, transcript, id: string;
  const t = await setup({}, pi => pi.on('session_tree', async () => {
    during = await t.rows().catch(e => e.message);
    transcript = await t.history(id).catch(e => e.message);
  }), pi => pi.on('session_before_tree', async () => {
    before = await t.rows();
  }));
  const root = t.parent.sessionManager.getLeafId()!;
  id = (await t.agent()).id;
  await t.restart();
  expect(await t.rows()).toHaveLength(1);
  await t.parent.navigateTree(root);
  expect(before).toHaveLength(1);
  expect(during).toMatch(/branch/);
  expect(transcript).toMatch(/branch/);
});

it('promotes only retained queued launches when an earlier navigation handler frees a slot', async () => {
  const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  let first: Job;
  const t = await setup({ maxConcurrent: 1 }, pi => pi.on('session_tree', async () => {
    release.resolve();
    await first.done;
  }));
  const current = trackJobs();
  const launch = (prompt: string) => start(t.parent, { subagent_type: 'audit', description: prompt, prompt });
  t.faux.setResponses([async () => {
    entered.resolve();
    await release.promise;
    return fauxAssistantMessage('first');
  }, fauxAssistantMessage('second')]);
  await launch('first');
  first = current();
  try {
    await entered.promise;
    const second = await launch('second');
    const keep = t.parent.sessionManager.getLeafId()!;
    await launch('third');
    const dropped = current();
    expect((await t.rows()).map(r => r.state)).toEqual(['running', 'queued', 'queued']);
    await t.parent.navigateTree(keep);
    expect(await t.result(second.id)).toMatchObject({ state: 'completed', result: 'second' });
    await dropped.done;
    expect(dropped.stopReason).toBe('session_end');
    expect(t.faux.state.callCount).toBe(2);
    expect(t.charges()).toHaveLength(2);
  } finally { release.resolve(); }
});

it('discards a pending notice on direct SDK disposal without publishing through a stale API', async () => {
  const current = trackJobs();
  const t = await setup();
  await start(t.parent, { subagent_type: 'audit', prompt: 'review', description: 'review', notify: true });
  const job = current();
  await job.done;
  expect(job.lineage.notice).toBeDefined();
  const errors = vi.spyOn(console, 'error');
  try {
    t.parent.dispose();
    await new Promise(resolve => setImmediate(resolve));
    expect(job.lineage.parent!.box!.closed).toBe(true);
    expect(job.lineage.notice).toBeUndefined();
    expect(errors).not.toHaveBeenCalled();
  } finally { errors.mockRestore(); }
});

it('deletes saved result snapshots on direct SDK disposal', async () => {
  const t = await setup();
  await t.agent();
  await t.restart();
  const { path } = (await t.call('processes', {})).structuredContent as { path: string };
  expect(read(path)).toContain('answer one');
  t.parent.dispose();
  await vi.waitFor(() => expect(existsSync(path)).toBe(false));
});

it('scopes live and cold ID lookups to the dispatch branch', async () => {
  const t = await setup();
  const root = t.parent.sessionManager.getLeafId()!;
  user(t.parent.sessionManager, 'dispatch');
  const first = await t.agent();
  expect(first).toMatchObject({state:'completed',name:'review',result:'answer one'});
  const leaf = t.parent.sessionManager.getLeafId()!;
  for (const saved of [false, true]) {
    if (saved) await t.restart();
    const index = await t.call('processes', {});
    expect(listing(index.structuredContent).filter(r=>r.kind==='agent')).toMatchObject([{ id: first.id, result: 'answer one' }]);
    const { path } = JSON.parse(contentText(index.content));
    expect(read(path)).not.toContain('sessionFile');
    const paths = [path];
    for (const ref of [first.id]) {
      const output = await t.result(ref);
      expect(output).toMatchObject({ id: first.id, result: 'answer one', ...(saved && { saved: true }) });
      const file = await t.history(ref);
      expect(texts(file)).toEqual(['first task', 'answer one']);
      paths.push(file);
    }
    for(const label of ['audit','review']) await expect(t.result(label)).rejects.toThrow('Unknown');
    await t.parent.navigateTree(root);
    for (const file of paths) expect(existsSync(file)).toBe(false);
    expect(await t.rows()).toEqual([]);
    for (const ref of [first.id, 'review']) {
      await expect(t.history(ref)).rejects.toThrow('unavailable');
      await expect(t.result(ref)).rejects.toThrow('Unknown');
    }
    await t.parent.navigateTree(leaf);
    expect(await t.result(first.id)).toMatchObject({ result: 'answer one' });
  }
  expect(await t.agent('another')).toMatchObject({name:'review'});
});

it('pins the earlier transcript across warm resume, navigation, restart and fork without allowing stale resume', async () => {
  const t = await setup();
  const { id } = await t.agent();
  const checkpoint = t.parent.sessionManager.getLeafId()!, file = t.saved().sessionFile;
  const fork = SessionManager.forkFrom(t.parent.sessionFile!, t.cwd, t.sessionDir);
  user(t.parent.sessionManager, 'dispatch follow-up');
  expect(await t.agent('follow-up', id)).toMatchObject({ result: 'answer two' });
  expect(t.saved().sessionFile).toBe(file);
  const later = t.parent.sessionManager.getLeafId()!;
  for (const restart of [false, true]) {
    if (restart) await t.restart();
    await t.parent.navigateTree(checkpoint);
    expect(await t.result(id)).toMatchObject({ id, result: 'answer one', saved: true });
    const path = await t.history(id);
    expect(texts(path)).toEqual(['first task', 'answer one']);
    await t.parent.navigateTree(later);
    expect(existsSync(path)).toBe(false);
    expect(texts(await t.history(id))).toEqual(['first task', 'answer one', 'follow-up', 'answer two']);
  }
  await t.restart(fork);
  expect(texts(await t.history(id))).toEqual(['first task', 'answer one']);
  expect(await t.agent('refuse', id)).toMatchObject({ state: 'error', error: expect.stringMatching(/conversation changed/) });
  expect(t.faux.state.callCount).toBe(2);
});

it('cold resumes two branches from the same saved answer without crossing their histories', async () => {
  const t = await setup();
  const { id } = await t.agent();
  const source = t.saved().sessionFile!, original = read(source);
  const base = t.parent.sessionManager.getLeafId()!;
  await t.restart();
  expect(await t.agent('left', id)).toMatchObject({ id, result: 'answer two' });
  const left = t.saved().sessionFile!;
  await t.restart();
  await t.parent.navigateTree(base);
  expect(texts(await t.history(id))).toEqual(['first task', 'answer one']);
  expect(await t.agent('right', id)).toMatchObject({ id, result: 'answer three' });
  expect(texts(await t.history(id))).toEqual(['first task', 'answer one', 'right', 'answer three']);
  expect(new Set([source, left, t.saved().sessionFile]).size).toBe(3);
  expect(read(source)).toBe(original);
  expect(read(left)).not.toContain('answer three');
});

it.each(['disk', 'memory'])('a parked branch cannot close the resumed child’s Pi resources (%s)', async parent => {
  const t = await setup(), job = trackJobs();
  const { id } = await t.agent();
  const base = t.parent.sessionManager.getLeafId()!;
  await t.restart(parent === 'memory' ? SessionManager.inMemory(t.cwd,
    { parentSession: t.parent.sessionFile }, t.parent.sessionManager.getBranch()) : undefined);
  await t.agent('left', id);
  const left = job().session!;
  await t.parent.navigateTree(base);
  const closing = Promise.withResolvers<void>(), finish = Promise.withResolvers<void>();
  vi.spyOn(left.extensionRunner, 'emit').mockImplementationOnce(async () => {
    closing.resolve();
    await finish.promise;
  });
  await start(t.parent, { resume: id, description: 'right', prompt: 'right' });
  await closing.promise;
  try {
    expect(await t.result(id)).toMatchObject({ id, result: 'answer three' });
    expect(job().session!.sessionId).not.toBe(left.sessionId);
  } finally { finish.resolve(); }
});

it('reopens the saved selection even if the new list default is unavailable', async () => {
  const t = await setup();
  const { id } = await t.agent();
  await t.restart();
  t.configure('unavailable, faux/reviewer');
  expect(await t.agent('follow-up', id)).toMatchObject({ result: 'answer two', model: 'faux/reviewer' });
});

it('does not silently reuse a live tool surface after a profile tightens', async () => {
  const t = await setup();
  const { id } = await t.agent();
  t.profile('audit', 'model: [faux/reviewer]\ntools: []\nextensions: false\nskills: false');
  await expect(t.agent('decline',id)).rejects.toThrow('permissions changed');
  expect(t.faux.state.callCount).toBe(1);
  t.configure();
  expect(await t.agent('retry', id)).toMatchObject({ result: 'answer two' });
});

it('does not strand the fleet, hold a slot or issue a request when its first checkpoint fails', async () => {
  const t = await setup({ maxConcurrent: 1 });
  const write = vi.spyOn(t.parent.sessionManager, 'appendCustomEntry').mockImplementationOnce(() => { throw Error('disk full'); });
  try {
    await expect(t.call('agent_run',{prompt:'first',description:'failed write',subagent_type:'audit'})).rejects.toThrow('disk full');
    expect((await t.call('processes', {})).structuredContent).toMatchObject({count:1});
    expect(t.faux.state.callCount).toBe(0);
  } finally { write.mockRestore(); }
  expect(await t.agent('retry')).toMatchObject({ result: 'answer one' });
});

it('reports a failed owner promptly and accounts for its surviving delegate despite a usage write error', async () => {
  const t = await setup({ maxConcurrent: 2 });
  t.profile('audit', 'extensions: false\nallowed_subagents: leaf');
  t.profile('leaf', 'extensions: false');
  const entered = Promise.withResolvers<AbortSignal>(), release = Promise.withResolvers<void>();
  t.faux.setResponses([
    fauxAssistantMessage(fauxToolCall('agent_run', { subagent_type: 'leaf', description: 'nested', prompt: 'nested', notify: false }), { stopReason: 'toolUse' }),
    async () => { await entered.promise; return fauxAssistantMessage([], { stopReason: 'error', errorMessage: 'invalid request' }); },
    async (_, options) => { entered.resolve(options!.signal!); await release.promise; return fauxAssistantMessage('late'); },
  ]);
  const sm = t.parent.sessionManager, append = sm.appendUsage.bind(sm);
  vi.spyOn(sm, 'appendUsage').mockImplementationOnce((...args) => { append(...args); throw Error('usage write failed'); });
  const notify = vi.spyOn(console, 'error').mockImplementation(() => {});
  onTestFinished(() => notify.mockRestore());
  const { id } = await start(t.parent, { subagent_type: 'audit', prompt: 'delegate', description: 'test' });
  try {
    const r = await t.result(id);
    expect(r).toMatchObject({ state: 'error', completedAt: expect.any(Number), error: 'invalid request' });
    expect(notify).toHaveBeenCalledWith(expect.any(String), expect.stringContaining('usage write failed'));
    expect((await entered.promise).aborted).toBe(false);
    expect(r.runningChildren).toBe(1);
    expect((await t.call('processes', {})).structuredContent).toMatchObject({ freeSlots: 1 });
    expect(t.saved()).toMatchObject({ id, status: 'error', error: r.error });
  } finally { release.resolve(); }
  await vi.waitFor(() => expect(t.charges()).toHaveLength(2));
  await t.restart();
  const totalTokens = t.charges().reduce((sum, e) => sum + e.usage.totalTokens, 0);
  expect(await t.result(id)).toMatchObject({ state: 'error', error: 'invalid request', usage: { totalTokens } });
  expect(t.charges().map(c => c.note)).toEqual(['audit', 'leaf']);
});

it('completes and releases the slot when usage cannot be saved, with only a warning', async () => {
  const ended: unknown[] = [];
  const t = await setup({ maxConcurrent: 1 }, pi => { pi.events.on('bitter-pi:agents:end', data => { ended.push(data); }); });
  vi.spyOn(t.parent.sessionManager, 'appendUsage').mockImplementationOnce(() => { throw Error('disk full'); });
  const notify = vi.spyOn(console, 'error').mockImplementation(() => {});
  onTestFinished(() => notify.mockRestore());
  const r = await runAgent(t.parent, { subagent_type: 'audit', prompt: 'first', description: 'test' });
  expect(r).toMatchObject({ state: 'completed', result: 'answer one' });
  expect(r).not.toHaveProperty('error');
  expect(r).not.toHaveProperty('partial');
  expect(notify).toHaveBeenCalledExactlyOnceWith(expect.any(String), expect.stringContaining('disk full'));
  expect(ended).toMatchObject([{ id: r.id, state: 'completed' }]);
  expect(await t.agent('next')).toMatchObject({ result: 'answer two' });
  await t.restart();
  expect(await t.result(r.id)).toMatchObject({ state: 'completed', result: 'answer one' });
});

it('keeps the answer and releases the slot on terminal write failure', async () => {
  const ended: unknown[] = [];
  const t = await setup({ maxConcurrent: 1 }, pi => { pi.events.on('bitter-pi:agents:end', data => { ended.push(data); }); });
  const sm = t.parent.sessionManager, save = sm.appendCustomEntry.bind(sm);
  vi.spyOn(sm, 'appendCustomEntry').mockImplementation((type, data) => {
    if (type === 'subagents:record' && (data as RecordData).result === 'answer one') throw Error('disk full');
    return save(type, data);
  });
  const r = await runAgent(t.parent, { subagent_type: 'audit', prompt: 'first', description: 'test' });
  expect(r).toMatchObject({ state: 'error', result: 'answer one', completedAt: expect.any(Number), error: expect.stringContaining('disk full') });
  expect(ended).toMatchObject([{ id: r.id, state: 'error' }]);
  expect(t.saved().status).toBe('running');
  expect(await t.agent('next')).toMatchObject({ result: 'answer two' });
  await t.restart();
  const restored = await t.result(r.id);
  expect(restored).toMatchObject({ state: 'unknown' });
  expect(restored.stopReason).toBeUndefined();
});

it('copies a child for a cloned parent, retaining its leaf, model, thinking and conversation', async () => {
  const t = await setup();
  const { id } = await t.agent();
  const source = t.saved().sessionFile!;
  const original = read(source);
  const old = SessionManager.open(source);
  const checkpoint = t.records().find(r => r.status === 'running');
  expect(checkpoint?.sessionLeaf).toEqual(expect.any(String));
  expect(checkpoint?.sessionLeaf).not.toBe(t.saved().sessionLeaf);
  expect(t.saved().sessionLeaf).toBe(old.getLeafId());
  expect(old.getHeader()?.parentSession).toBe(t.parent.sessionFile);
  await t.restart(SessionManager.forkFrom(t.parent.sessionFile!, t.cwd, t.sessionDir));
  expect(texts(await t.history(id))).toEqual(['first task', 'answer one']);
  const request: string[] = [];
  t.faux.setResponses([ctx => {
    for (const m of ctx.messages) if (m.role === 'user' || m.role === 'assistant') request.push(contentText(m.content));
    return fauxAssistantMessage('fork answer');
  }, fauxAssistantMessage('last answer')]);
  expect(await t.agent('follow up', id)).toMatchObject({ id, type: 'audit', model: 'faux/reviewer',
    thinking: 'high', result: 'fork answer' });
  expect(request).toEqual(['first task', 'answer one', 'follow up']);
  const file = t.saved().sessionFile!;
  expect(dirname(file)).toBe(join(dirname(t.parent.sessionFile!), t.parent.sessionId));
  const copy = SessionManager.open(file);
  expect(copy.getHeader()?.parentSession).toBe(t.parent.sessionFile);
  expect(copy.getEntries().slice(0, old.getEntries().length)).toEqual(old.getEntries());
  expect(t.saved().sessionLeaf).toBe(copy.getLeafId());
  await t.restart();
  expect(await t.agent('more', id)).toMatchObject({ id, result: 'last answer' });
  expect(t.saved().sessionFile).not.toBe(file);
  expect(SessionManager.open(t.saved().sessionFile!).getSessionId()).not.toBe(copy.getSessionId());
  expect(read(source)).toBe(original);
});

it('keeps a saved worker available through successive forks without copying it until resume', async () => {
  const t = await setup();
  const { id } = await t.agent();
  const source = t.saved().sessionFile!, original = read(source);
  let file = t.parent.sessionFile!;
  for (let i = 0; i < 4; i++) file = SessionManager.forkFrom(file, t.cwd, t.sessionDir).getSessionFile()!;
  await t.restart(SessionManager.open(file));
  expect(t.saved().sessionFile).toBe(source);
  expect(texts(await t.history(id))).toEqual(['first task', 'answer one']);
  expect(await t.agent('follow up', id)).toMatchObject({ result: 'answer two' });
  expect(texts(await t.history(id))).toEqual(['first task', 'answer one', 'follow up', 'answer two']);
  expect(read(source)).toBe(original);
});

it('names the missing fork link instead of blaming a readable worker transcript', async () => {
  const t = await setup();
  const { id } = await t.agent();
  const first = SessionManager.forkFrom(t.parent.sessionFile!, t.cwd, t.sessionDir).getSessionFile()!;
  const second = SessionManager.forkFrom(first, t.cwd, t.sessionDir);
  await t.restart(second);
  rmSync(first);
  await expect(t.history(id)).rejects.toThrow(/fork.*ENOENT/);
  expect(existsSync(t.saved().sessionFile!)).toBe(true);
});

it('rejects a matching record and leaf copied to an unrelated parent rather than a verified fork', async () => {
  const t = await setup();
  const { id } = await t.agent();
  const file = t.saved().sessionFile!, original = read(file);
  const stranger = SessionManager.create(t.cwd, t.sessionDir);
  user(stranger, 'unrelated parent');
  stranger.appendCustomEntry('subagents:record', t.saved());
  await t.restart(stranger);
  await expect(t.history(id)).rejects.toThrow('unavailable');
  expect(await t.agent('refuse',id)).toMatchObject({state:'error'});
  expect(t.faux.state.callCount).toBe(1);
  expect(read(file)).toBe(original);
});

// Keep the real child file but simulate losing the rest of the parent's writes.
function interruptAt(file: string, status: 'running' | 'queued') {
  const lines = read(file).trimEnd().split('\n');
  const end = lines.findLastIndex(line => {
    const e = JSON.parse(line);
    return e.customType === 'subagents:record' && e.data.status === status;
  });
  expect(end).toBeGreaterThan(0);
  writeFileSync(file, lines.slice(0, end + 1).join('\n') + '\n');
}

it('recovers an isolated running child past its checkpoint only for the original parent', async () => {
  const t = await setup();
  const root = t.parent.sessionManager.getLeafId()!;
  t.profile('audit', 'tools: read\nextensions: false\nallowed_subagents: all');
  const { id } = await t.agent('before crash', undefined, { isolated: true });
  const checkpoint = t.records().find(r => r.status === 'running')!;
  const child = SessionManager.open(checkpoint.sessionFile!);
  expect(child.getLeafId()).not.toBe(checkpoint.sessionLeaf);
  expect(child.getBranch().map(e => e.id)).toContain(checkpoint.sessionLeaf);
  const file = t.parent.sessionFile!;
  interruptAt(file, 'running');
  await t.restart(SessionManager.forkFrom(file, t.cwd, t.sessionDir));
  await expect(t.history(id)).rejects.toThrow('unavailable');
  expect(await t.agent('refuse', id)).toMatchObject({ state: 'error', error: expect.stringMatching(/conversation changed/) });
  expect(t.faux.state.callCount).toBe(1);

  await t.restart(SessionManager.open(file, t.sessionDir));
  const running = t.parent.sessionManager.getLeafId()!;
  expect(await t.result(id)).toMatchObject({ saved: true, state: 'unknown' });
  const path = await t.history(id);
  expect(texts(path)).toEqual(['before crash', 'answer one']);
  await t.parent.navigateTree(root);
  expect(existsSync(path)).toBe(false);
  await expect(t.history(id)).rejects.toThrow('unavailable');
  await t.parent.navigateTree(running);
  expect(texts(await t.history(id))).toEqual(['before crash', 'answer one']);
  let available: string[] = [];
  t.faux.setResponses([ctx => { available = tools(ctx); return fauxAssistantMessage('recovered'); }]);
  const resumed = await t.agent('continue', id);
  expect(resumed, resumed.error).toMatchObject({ id, result: 'recovered' });
  expect(available).toEqual(['read']);
  expect(texts(await t.history(id))).toEqual(['before crash', 'answer one', 'continue', 'recovered']);
  await t.parent.navigateTree(running);
  await expect(t.history(id)).rejects.toThrow('unavailable');
});

it('does not recover later work through the queued receipt of an unvalidated resume', async () => {
  const t = await setup();
  const { id } = await t.agent();
  const base = t.parent.sessionManager.getLeafId()!;
  expect(await t.agent('follow-up', id)).toMatchObject({ result: 'answer two' });
  await t.restart();
  await t.parent.navigateTree(base);
  const refused = { state: 'error', error: expect.stringMatching(/conversation changed/) };
  expect(await t.agent('stale resume', id)).toMatchObject(refused);
  // Lose the refusal: the queued record still points at answer one's file and leaf.
  interruptAt(t.parent.sessionFile!, 'queued');
  await t.restart();
  expect(await t.result(id)).toMatchObject({ saved: true, state: 'unknown' });
  await expect(t.history(id)).rejects.toThrow('unavailable');
  expect(await t.agent('retry', id)).toMatchObject(refused);
  expect(t.faux.state.callCount).toBe(2);
});

it('keeps the original parent grant by alias on live resume, but cannot regrant it on cold resume', async () => {
  const t = await setup();
  const paths: string[] = [], snapshots: string[][] = [], grants: boolean[] = [];
  t.faux.setResponses(Array.from({ length: 5 }, () => ctx => {
    const last = ctx.messages.at(-1);
    if (last?.role === 'toolResult') {
      const { path } = JSON.parse(toolResults(ctx, 'history').at(-1)!);
      paths.push(path);
      snapshots.push(texts(path));
      return fauxAssistantMessage('read');
    }
    grants.push(tools(ctx).includes('history'));
    if (grants.length === 3) return fauxAssistantMessage('cold');
    return fauxAssistantMessage([fauxToolCall('history',{ id: grants.length === 1 ? t.parent.sessionId : 'parent' })], { stopReason: 'toolUse' });
  }));
  const { id } = await t.agent('start', undefined, { inherit_context: true });
  user(t.parent.sessionManager, 'later parent');
  expect(await t.agent('live', id)).toMatchObject({ id, result: 'read' });
  expect(snapshots).toEqual([['original parent'], ['original parent']]);
  for (const path of paths) expect(existsSync(path)).toBe(false);
  await t.restart();
  expect(await t.agent('reopen', id, { inherit_context: true })).toMatchObject({ id, result: 'cold' });
  expect(grants).toEqual([true, true, false]);
});

it('reports the original built-ins on warm resume and the selection change on cold resume', async () => {
  const t = await setup();
  t.profile('audit', 'extensions: false');
  const seen: string[][] = [];
  t.faux.setResponses(Array.from({ length: 3 }, () => ctx => {
    seen.push(tools(ctx));
    return fauxAssistantMessage('ok');
  }));
  t.parent.setActiveToolsByName(['read', 'agent_run', 'wait']);
  const first = await start(t.parent, { subagent_type: 'audit', prompt: 'first', description: 'first', isolated: true });
  expect(first).toMatchObject({ builtins: ['read'], profileUpdate: expect.stringContaining('built-ins: inherited') });
  expect(await t.result(first.id)).toMatchObject({ result: 'ok', builtins: ['read'] });
  t.parent.setActiveToolsByName(['write', 'agent_run', 'wait']);
  const resume = { resume: first.id, description: 'again', prompt: 'again' };
  const warm = await start(t.parent, resume);
  expect(warm).toMatchObject({ invocation: 2, builtins: ['read'] });
  expect(warm).not.toHaveProperty('previousBuiltins');
  expect(await t.result(first.id)).toMatchObject({ result: 'ok' });
  await t.restart();
  expect(await t.result(first.id)).toMatchObject({ saved: true, builtins: ['read'] });
  t.parent.setActiveToolsByName(['write', 'agent_run', 'wait']);
  const cold = await start(t.parent, resume);
  expect(cold).toMatchObject({ invocation: 3, builtins: ['write'], previousBuiltins: ['read'] });
  expect(await t.result(first.id)).toMatchObject({ result: 'ok', builtins: ['write'] });
  expect(seen).toEqual([['read'], ['read'], ['write']]);
});

it('freezes inherited built-ins and denies excluded parent history before queue admission', async () => {
  const t = await setup({ maxConcurrent: 1 }), current = trackJobs();
  t.profile('audit', 'disallowed_tools: [history, bash]');
  const release = Promise.withResolvers<void>(), entered = Promise.withResolvers<void>();
  let input = '', selected: string[] = [];
  t.faux.setResponses([
    async () => { entered.resolve(); await release.promise; return fauxAssistantMessage('ok'); },
    ctx => {
      selected = tools(ctx);
      input = contentText(ctx.messages.find(m => m.role === 'user')!.content);
      return fauxAssistantMessage('done');
    },
  ]);
  const task = { subagent_type: 'audit', isolated: true, description: 'check' };
  await start(t.parent, { ...task, prompt: 'occupy slot' });
  try {
    await entered.promise;
    t.parent.setActiveToolsByName(['read', 'bash', 'agent_run', 'wait']);
    const queued = await start(t.parent, { ...task, prompt: 'queued', inherit_context: true });
    expect(queued).toMatchObject({ state: 'queued', builtins: ['read'] });
    expect(t.saved()).toMatchObject({ status: 'queued', builtins: ['read'] });
    expect(current().parentHistory).toBeUndefined();
    expect(current().inheritContext).toBe(false);
    t.parent.setActiveToolsByName(['write', 'agent_run', 'wait']);
    release.resolve();
    expect(await t.result(queued.id)).toMatchObject({ result: 'done', builtins: ['read'], inheritContext: false });
    expect(selected).toEqual(['read']);
    expect(input).toBe('queued');
  } finally { release.resolve(); }
});

it('shares the launch snapshot by parent alias with a child that starts after queueing', async () => {
  const t = await setup({ maxConcurrent: 1 }), current = trackJobs();
  const release = Promise.withResolvers<void>(), entered = Promise.withResolvers<void>();
  let snapshot: string[] = [];
  t.faux.setResponses([
    async () => { entered.resolve(); await release.promise; return fauxAssistantMessage('ok'); },
    fauxAssistantMessage(fauxToolCall('history', { id: 'parent' }), { stopReason: 'toolUse' }),
    ctx => { snapshot = texts(JSON.parse(toolResults(ctx, 'history')[0]).path); return fauxAssistantMessage('read'); },
  ]);
  await start(t.parent, { subagent_type: 'audit', prompt: 'occupy slot', description: 'first' });
  try {
    await entered.promise;
    const { id } = await start(t.parent, { subagent_type: 'audit', prompt: 'queued', description: 'queued', inherit_context: true });
    expect(current().status).toBe('queued');
    user(t.parent.sessionManager, 'later parent');
    release.resolve();
    expect(await t.result(id)).toMatchObject({ state: 'completed', result: 'read' });
    expect(snapshot).toEqual(['original parent']);
  } finally { release.resolve(); }
});

it('resolves the parent alias to the immediate caller of a nested child', async () => {
  const t = await setup(), current = trackJobs();
  t.profile('audit', 'extensions: false\nallowed_subagents: leaf');
  t.profile('leaf', 'extensions: false');
  let snapshot: string[] = [];
  t.faux.setResponses([
    fauxAssistantMessage(fauxToolCall('agent_run', { subagent_type: 'leaf', description: 'nested', prompt: 'nested',
      notify: false, inherit_context: true }), { stopReason: 'toolUse' }),
    ctx => fauxAssistantMessage(fauxToolCall('wait', { completionOf: JSON.parse(toolResults(ctx)[0]).id }), { stopReason: 'toolUse' }),
    fauxAssistantMessage(fauxToolCall('history', { id: 'parent' }), { stopReason: 'toolUse' }),
    ctx => { snapshot = texts(JSON.parse(toolResults(ctx, 'history')[0]).path); return fauxAssistantMessage('leaf'); },
    fauxAssistantMessage('done'),
  ]);
  await t.agent();
  expect(current().result).toBe('leaf');
  expect(snapshot).toContain('first task');
  expect(snapshot).not.toContain('original parent');
});

it('restores a queued cold resume rejected after navigation on its own branch', async () => {
  const t = await setup({ maxConcurrent: 1 });
  const { id } = await t.agent();
  await t.restart();
  const tree = t.parent.sessionManager, root = tree.getBranch()[0].id;
  const release = Promise.withResolvers<void>(), entered = Promise.withResolvers<void>();
  t.faux.setResponses([async () => { entered.resolve(); await release.promise; return fauxAssistantMessage('ok'); }]);
  const first=await start(t.parent,{subagent_type:'audit',prompt:'occupy slot',description:'first'});
  try {
    await entered.promise;
    t.configure('missing');
    const current = trackJobs();
    const resume=await start(t.parent,{prompt:'reopen',description:'reopen',resume:id});
    expect(resume.invocation).toBe(2);
    expect(t.saved()).toMatchObject({ id, status: 'queued' });
    const dispatch = tree.getLeafId()!;
    await t.parent.navigateTree(root);
    release.resolve();
    await current().done;
    expect(t.faux.state.callCount).toBe(2);
    expect(t.records().some(r => r.id === id)).toBe(false);
    await t.parent.navigateTree(dispatch);
    expect(await t.result(id)).toMatchObject({id,invocation:2,state:'stopped'});
    await t.restart();
    expect(await t.result(id)).toMatchObject({id,invocation:2,state:'stopped'});
  } finally { release.resolve(); }
});

it.each(['running', 'completed'])('never exports a legacy %s record lacking a leaf', async status => {
  const t = await setup();
  const { id } = await t.agent();
  t.parent.sessionManager.appendCustomEntry('subagents:record', { ...t.saved(), status, sessionLeaf: undefined });
  await t.restart();
  for (const ref of [id, 'review']) await expect(t.history(ref)).rejects.toThrow('unavailable');
  expect(await t.result(id)).toMatchObject({ id, result: 'answer one', saved: true });
});

it('recovers the saved leaf before a torn tail without modifying the original', async () => {
  const t = await setup();
  const { id } = await t.agent();
  const file = t.saved().sessionFile!;
  const damaged = read(file) + '{"type":"message"';
  await t.restart();
  writeFileSync(file, damaged);
  expect(texts(await t.history(id))).toContain('answer one');
  expect(await t.agent('resume', id)).toMatchObject({ state: 'completed', result: 'answer two' });
  expect(t.saved().sessionFile).not.toBe(file);
  expect(read(file)).toEqual(damaged);
});

it.each(['deleted', 'empty', 'truncated', 'malformed message', 'advanced leaf'])(
  'refuses damaged child sessions (%s) without rewriting or dispatching and reports a new failure', async damage => {
    const t = await setup();
    const { id } = await t.agent();
    const file = t.saved().sessionFile!;
    const original = read(file);
    await t.restart();
    if (damage === 'deleted') rmSync(file);
    if (damage === 'empty') writeFileSync(file, '');
    if (damage === 'truncated') writeFileSync(file, original.slice(0, -20));
    if (damage === 'malformed message') writeFileSync(file, original.replace('"first task"', '???'));
    if (damage === 'advanced leaf') user(SessionManager.open(file), 'unrelated continuation');
    const bytes = () => existsSync(file) ? read(file) : undefined;
    const damaged = bytes();
    if (damage === 'advanced leaf') expect(texts(await t.history(id))).toEqual(['first task', 'answer one']);
    else await expect(t.history(id)).rejects.toThrow('unavailable');
    const refused = await t.agent('refuse', id);
    expect.soft(t.faux.state.callCount).toBe(1);
    expect.soft(bytes() === damaged, 'resume mutated the damaged child file').toBe(true);
    expect(refused).toMatchObject({state:'error',invocation:2});
    expect(await t.result(id)).not.toHaveProperty('result');
    expect(t.saved().sessionFile).toBe(file);
    await t.restart();
    expect(await t.result(id)).toMatchObject({saved:true,state:'error',invocation:2});
    if (damage === 'deleted') {
      expect(await t.agent('replacement')).toMatchObject({name:'review'});
    } else {
      writeFileSync(file, original);
      expect(await t.agent('retry', id)).toMatchObject({ id, result: 'answer two' });
    }
  });

it.each(['before_agent_start', 'tool_result'])('blocks a model switch at %s on live resume and permits a clean retry', async event => {
  const t = await setup();
  const path = join(t.cwd, 'switch.ts');
  writeFileSync(path, `export default pi => pi.on('${event}', async (e, ctx) => {
    if (e.type === 'before_agent_start' && e.prompt !== 'switch') return;
    await pi.setModel(ctx.modelRegistry.find('faux', 'parent'));
  });`);
  t.configure('reviewer', path);
  const { id } = await t.agent();
  const models: string[] = [];
  const allowed = event === 'tool_result' ? ['reviewer'] : [];
  t.faux.setResponses(Array.from({ length: 3 }, (_, i) => (_ctx, _opts, _state, model) => {
    models.push(model.id);
    if (event === 'tool_result' && i === 0) {
      return fauxAssistantMessage(fauxToolCall('read', { path }), { stopReason: 'toolUse' });
    }
    return fauxAssistantMessage('retry answer');
  }));
  const current = trackJobs();
  const refused = await t.agent('switch', id);
  expect(current().contextPercent).toBeUndefined();
  expect.soft(models).toEqual(allowed);
  expect.soft(refused).toMatchObject({ state: 'error', error: expect.stringMatching(/model/i) });
  const retry = await t.agent('retry', id);
  expect(retry, retry.error).toMatchObject({ id, state: 'completed', model: 'faux/reviewer', result: 'retry answer' });
  expect(models).toEqual([...allowed, 'reviewer']);
});

it.each(['missing profile', 'different case', 'unavailable model', 'disallowed model', 'post-bind switch'])(
  'preserves the checkpoint and retries immediately after %s', async reason => {
    const t = await setup();
    const { id } = await t.agent();
    await t.restart();
    const before = t.records();
    const dir = dirname(t.saved().sessionFile!), files = readdirSync(dir);
    if (reason === 'missing profile') rmSync(join(t.cwd, '.pi/agents/audit.md'));
    if (reason === 'different case') t.profile('audit', 'name: Audit\nmodel: [faux/reviewer]\ntools: read,write\nextensions: false');
    if (reason === 'unavailable model') t.configure('missing');
    if (reason === 'disallowed model') t.configure('parent');
    if (reason === 'post-bind switch') {
      const path = join(t.cwd, 'switch.ts');
      writeFileSync(path, `export default pi => pi.on('session_start', async (_, ctx) => {
        await pi.setModel(ctx.modelRegistry.find('faux', 'parent'));
      });`);
      t.configure('reviewer', path);
    }
    if (reason==='missing profile'||reason==='different case') {
      await expect(t.agent('refuse',id)).rejects.toThrow();
      expect(t.records()).toEqual(before);
      expect(await t.result(id)).toMatchObject({saved:true,result:'answer one'});
    } else {
      expect(await t.agent('refuse',id)).toMatchObject({state:'error',invocation:2});
      expect(await t.result(id)).not.toHaveProperty('result');
      expect(t.saved().sessionLeaf).toBe(before.at(-1)?.sessionLeaf);
    }
    expect(readdirSync(dir)).toEqual(files);
    expect(t.faux.state.callCount).toBe(1);
    t.configure();
    const retry = await t.agent('retry', id);
    expect(retry, retry.error).toMatchObject({ id, result: 'answer two', model: 'faux/reviewer' });
    expect(texts(await t.history(id))).toEqual(['first task', 'answer one', 'retry', 'answer two']);
  });

it.each([false, true])('preserves the running checkpoint error and tries to remove only the copy (cleanup fails: %s)', async failCleanup => {
  const t = await setup();
  const { id } = await t.agent();
  const file = t.saved().sessionFile!, dir = dirname(file), files = readdirSync(dir);
  await t.restart();
  const warning = vi.spyOn(console, 'error').mockImplementation(() => {});
  onTestFinished(() => warning.mockRestore());
  const sm = t.parent.sessionManager, save = sm.appendCustomEntry.bind(sm);
  const append = vi.spyOn(sm, 'appendCustomEntry').mockImplementation((type, data) => {
    const record = data as RecordData;
    if (type === 'subagents:record' && record.status === 'running') {
      if (failCleanup) {
        // Make unlinking the private copy fail independently of the checkpoint write.
        const copy = record.sessionFile!;
        renameSync(copy, copy + '.moved');
        mkdirSync(copy);
      }
      throw Error('disk full');
    }
    return save(type, data);
  });
  try { expect(await t.agent('try', id)).toMatchObject({ state: 'error', error: 'disk full' }); }
  finally { append.mockRestore(); }
  expect(t.faux.state.callCount).toBe(1);
  if (failCleanup) expect(warning).toHaveBeenCalledWith(expect.any(String), expect.stringMatching(/cleanup.*directory/i));
  else expect(readdirSync(dir)).toEqual(files);
  expect(t.saved().sessionFile).toBe(file);
  expect(await t.agent('retry', id)).toMatchObject({ result: 'answer two' });
});

it('resumes an inherited local model with an absolute path for its ID', async () => {
  const t = await setup(), runtime = t.parent.modelRuntime;
  t.profile('audit', 'extensions: false');
  const local = fauxProvider({ provider: 'local', models: [{ id: '/models/Q4_K_M.gguf' }] });
  local.setResponses([fauxAssistantMessage('first'), fauxAssistantMessage('second')]);
  runtime.registerNativeProvider(local.provider);
  await runtime.setRuntimeApiKey('local', 'test');
  await runtime.refresh({ allowNetwork: false });
  await t.parent.setModel(local.getModel());
  const { id } = await t.agent();
  await t.restart();
  expect(await t.agent('try', id)).toMatchObject({ result: 'second', model: 'local//models/Q4_K_M.gguf' });
});

it.each(['before_agent_start', 'agent_end'])('checks the child selection, not the parent checkpoint, after %s', async event => {
  const t = await setup(), path = join(t.cwd, 'switch.ts');
  writeFileSync(path, `export default pi => pi.on('${event}', async (_, ctx) => {
    await pi.setModel(ctx.modelRegistry.find('faux', 'reviewer'));
  });`);
  t.configure('reviewer', path);
  t.profile('audit', 'extensions: true');
  const { id } = await t.agent();
  const interrupted = event === 'before_agent_start';
  if (interrupted) {
    const file = t.parent.sessionFile!, lines = read(file).trimEnd().split('\n');
    const running = lines.findIndex(line => JSON.parse(line).data?.status === 'running');
    writeFileSync(file, lines.slice(0, running + 1).join('\n') + '\n');
  }
  await t.restart();
  expect(t.saved().modelId).toBe('faux/parent');
  const runtime = t.parent.modelRuntime, reduced = fauxProvider({ models: [{ id: interrupted ? 'reviewer' : 'parent' }] });
  runtime.registerNativeProvider(reduced.provider);
  await runtime.refresh({ allowNetwork: false });
  if (interrupted) {
    await t.parent.setModel(reduced.getModel());
    reduced.setResponses([fauxAssistantMessage('fresh')]);
    expect(await t.agent('try', id)).toMatchObject({ result: 'fresh', model: 'faux/reviewer' });
  } else {
    const create = vi.spyOn(SessionManager, 'create');
    try {
      expect(await t.agent('try', id)).toMatchObject({ state: 'error', error: expect.stringContaining('faux/reviewer') });
      expect(create).not.toHaveBeenCalled();
    } finally { create.mockRestore(); }
  }
});

it('discards the copy if Pi cannot open it; the original stays resumable', async () => {
  const t = await setup();
  const { id } = await t.agent();
  const file = t.saved().sessionFile!, dir = dirname(file), files = readdirSync(dir);
  await t.restart();
  const open = vi.spyOn(SessionManager.prototype, 'setSessionFile').mockImplementationOnce(() => { throw Error('cannot open copy'); });
  try {
    expect(await t.agent('refused', id)).toMatchObject({ state: 'error', error: 'cannot open copy' });
    expect(t.saved().sessionFile).toBe(file);
    expect(readdirSync(dir)).toEqual(files);
  } finally { open.mockRestore(); }
  expect(await t.agent('retry', id)).toMatchObject({ result: 'answer two' });
});

it('separates failed sibling invocation 2 from a successful invocation 2 and retains the original conversation', async () => {
  const t = await setup();
  const first = await t.agent();
  const {id} = first;
  const base = t.parent.sessionManager.getLeafId()!;
  const file = t.saved().sessionFile!, original=read(file);
  await t.restart();
  user(t.parent.sessionManager, 'left');
  writeFileSync(file, '');
  const failed = await t.agent('cannot open', id);
  expect(failed).toMatchObject({state:'error', id, invocation:2, createdAt:first.createdAt});
  expect(failed).not.toHaveProperty('result');
  const left = t.parent.sessionManager.getLeafId()!;
  writeFileSync(file, original);
  await t.parent.navigateTree(base);
  user(t.parent.sessionManager, 'right');
  const success = await t.agent('try sibling',id);
  expect(success).toMatchObject({state:'completed',id,invocation:2,createdAt:first.createdAt,result:'answer two'});
  const right = t.parent.sessionManager.getLeafId()!;
  await t.parent.navigateTree(left);
  expect(await t.result(id)).toMatchObject({state:'error',invocation:2,error:failed.error});
  expect(texts(await t.history(id))).toEqual(['first task', 'answer one']);
  await t.parent.navigateTree(right);
  expect(await t.result(id)).toMatchObject({state:'completed',invocation:2,result:'answer two'});
  expect(t.faux.state.callCount).toBe(2);
});

it('does not treat a historical running checkpoint as permission to recover a later saved answer', async()=>{
  const t=await setup();
  const {id}=await t.agent();
  const running=t.parent.sessionManager.getBranch().find(e=>e.type==='custom' && e.customType==='subagents:record' && (e.data as RecordData).status==='running')!;
  await t.restart();
  await t.parent.navigateTree(running.id);
  await expect(t.history(id)).rejects.toThrow('unavailable');
  const failed=await t.agent('not that run',id);
  expect(failed).toMatchObject({state:'error',error:expect.stringMatching(/Saved agent conversation changed/)});
  expect(t.faux.state.callCount).toBe(1);
});
