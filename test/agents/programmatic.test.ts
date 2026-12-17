import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import {
  fauxAssistantMessage as reply, fauxProvider, fauxText, fauxThinking, fauxToolCall, getCurrentSystemPrompt, type FauxResponseFactory, type FauxResponseStep,
} from '@earendil-works/pi-ai';
import {
  createAgentSession, createCodemodeExtension, DefaultResourceLoader, ModelRuntime,
  SessionManager, SettingsManager,
} from '@earendil-works/pi-coding-agent';
import { expect, it, onTestFinished, vi } from 'vitest';
import agents from '../../extensions/agents.ts';
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import system from '../../extensions/system.ts';
import { listing, firstUserText, project, tools, toolResults } from './helpers/print-mode-runner.ts';

const task = { subagent_type: 'audit', prompt: 'inspect', description: 'review', name: 'Lead' };
const callTool = (name: string, args = {}) => reply(fauxToolCall(name, args), { stopReason: 'toolUse' });

async function setup(settings = {}, withSystem = false) {
  const { cwd, agentDir, profile, sessionDir } = project({ maxConcurrent: 2, ...settings });
  profile('audit', 'model: [faux/reviewer]\ntools: read\nextensions: false\nskills: false');
  profile('append', 'tools: read\nprompt_mode: append');
  if (withSystem) profile('editor', 'tools: read, edit\nprompt_mode: append\nextensions: false');
  writeFileSync(agentDir + '/settings.json', JSON.stringify({ defaultTools: ['+codemode'] }));
  const previous = process.cwd();
  onTestFinished(() => { process.chdir(previous); vi.unstubAllEnvs(); });
  process.chdir(cwd);
  vi.stubEnv('HOME', agentDir).stubEnv('PI_CODING_AGENT_DIR', agentDir)
    .stubEnv('PI_CODING_AGENT_SESSION_DIR', sessionDir).stubEnv('PI_OFFLINE', '1');
  const faux = fauxProvider({ models: [{ id: 'parent' }, { id: 'reviewer', reasoning: true }] });
  const modelRuntime = await ModelRuntime.create({ refreshOnCreate: false, modelsPath: null });
  modelRuntime.registerNativeProvider(faux.provider);
  await modelRuntime.setRuntimeApiKey('faux', 'test');
  await modelRuntime.refresh({ allowNetwork: false });
  const settingsManager = SettingsManager.inMemory({ defaultTools: ['+codemode'], retry: { enabled: false } }, { projectTrusted: true });
  const policy = (pi: ExtensionAPI) => {
    pi.on('before_agent_start', ({ systemPromptOptions }) => { systemPromptOptions.promptGuidelines.push('Parent-only policy.'); });
  };
  const resourceLoader = new DefaultResourceLoader({
    cwd, agentDir, settingsManager, extensionFactories: [agents, createCodemodeExtension(), ...(withSystem ? [system, policy] : [])],
    noContextFiles: true, noSkills: true, noPromptTemplates: true, noThemes: true,
  });
  await resourceLoader.reload();
  const sessionManager = SessionManager.inMemory(cwd);
  const { session } = await createAgentSession({
    cwd, agentDir, settingsManager, resourceLoader, sessionManager, modelRuntime, model: faux.getModel(),
  });
  onTestFinished(async () => {
    try { await session.extensionRunner.emit({ type: 'session_shutdown', reason: 'quit' }); }
    finally { session.dispose(); }
  });
  await session.bindExtensions({});
  let seq = 0;
  const direct = (name: string, args = {}) => {
    const id = `direct-${++seq}`;
    return session.getToolDefinition(name)!.execute(id, args, undefined, undefined,
      session.extensionRunner.createToolContext(id, undefined));
  };
  // Only the two outer calls belong to the parent. Inspect QuickJS output, not nested SDK events.
  async function script(code: string, ...children: FauxResponseStep[]) {
    faux.setResponses([callTool('codemode', { code: `const task = ${JSON.stringify(task)};\n${code}` }), ...children, reply('done')]);
    await session.prompt('PARENT_ONLY');
    const [output] = toolResults(session, 'codemode');
    expect(output, output).toMatch(/^Script completed/);
    expect(session.getLastAssistantText(), output).toBe('done');
    expect(faux.state.callCount).toBe(2 + children.length);
    expect(session.messages.some(m => m.role === 'custom' && m.customType === 'subagent-notification')).toBe(false);
    return JSON.parse(output.split('Output:\n')[1]);
  }
  return { direct, script, faux, sessionManager, runner: session.extensionRunner };
}

it.each([true, false])('keeps generated tool guidance aligned with the actual grant (isolated: %s)', async isolated => {
  const { direct, faux } = await setup();
  let content = '', available: string[] = [];
  faux.setResponses([ctx => {
    available = tools(ctx);
    content = getCurrentSystemPrompt(ctx.messages);
    return reply('ok');
  }]);
  const result = await direct('agent', { ...task, subagent_type: 'append', run_in_background: false, isolated });
  expect(result.structuredContent).toMatchObject({ result: 'ok' });
  expect(available.includes('codemode')).toBe(!isolated);
  expect(content.includes('Use codemode to batch')).toBe(!isolated);
  expect(content).toContain('Use read to examine files');
  expect(content).not.toContain('Use edit for targeted changes');
});

it.each([true, false])('System describes only the append child’s own tools (isolated: %s)', async isolated => {
  const { script } = await setup({}, true);
  let content = '';
  const result = await script(`return await tools.agent({ ...task, subagent_type: 'append', run_in_background: false, isolated: ${isolated} });`, ctx => {
    content = getCurrentSystemPrompt(ctx.messages);
    return reply('checked');
  });
  expect(result.result).toBe('checked');
  expect(content).toContain('You are a coding agent running inside Pi.');
  expect(content).toContain('Parent-only policy.');
  expect(content).toContain('docs/extensions.md');
  expect(content.includes('Code Mode runs')).toBe(!isolated);
  expect(content).not.toMatch(/oldText|delegate work|PI_\*/);
});

it.each([true, false])('keeps policy, docs and edit constraints without discovered extensions (isolated: %s)', async isolated => {
  const { script } = await setup({}, true);
  let content = '';
  await script(`return await tools.agent({ ...task, subagent_type: 'editor', run_in_background: false, isolated: ${isolated} });`, ctx => {
    content = getCurrentSystemPrompt(ctx.messages);
    expect(tools(ctx)).toContain('edit');
    return reply('checked');
  });
  expect(content).toContain('Parent-only policy.');
  expect(content).toContain('docs/extensions.md');
  expect(content.match(/oldText/g)).toHaveLength(1);
  expect(content).not.toContain('delegate work');
});

it('omits isolated edit guidance when the CLI limits the child to read', async () => {
  const { script } = await setup({}, true);
  const argv = process.argv;
  onTestFinished(() => { process.argv = argv; });
  process.argv = [process.execPath, 'pi', '--tools', 'read,agent'];
  let content = '';
  await script("return await tools.agent({ ...task, subagent_type: 'editor', run_in_background: false, isolated: true });", ctx => {
    content = getCurrentSystemPrompt(ctx.messages);
    expect(tools(ctx)).toEqual(['read']);
    return reply('checked');
  });
  expect(content).toContain('Parent-only policy.');
  expect(content).not.toContain('oldText');
});

it('uses System for a profile launched from the idle /agents menu', async () => {
  const { runner, faux } = await setup({}, true);
  const ctx = runner.createCommandContext();
  const ui = { ...ctx.ui, editor: async () => 'check', select: async (_: string, rows: string[]) =>
    rows.find(s => s.startsWith('append ')) ?? 'Message' };
  let prompt = '';
  faux.setResponses([request => { prompt = getCurrentSystemPrompt(request.messages); return reply('checked'); }]);
  await runner.getCommand('agents')!.handler('', { ...ctx, mode: 'rpc', hasUI: true, ui });
  await vi.waitFor(() => expect(prompt).toContain('You are a coding agent running inside Pi.'), { timeout: 3000 });
  expect(prompt).toContain('docs/extensions.md');
  expect(prompt).not.toContain('Use edit for targeted changes');
});

it('reads parallel Code Mode launches in order, deduplicating handles and retaining missing IDs', async () => {
  const { script } = await setup();
  const answer: FauxResponseFactory = ctx => reply(`checked ${firstUserText(ctx)}`);
  const { jobs, rows } = await script(`
    const jobs = await Promise.all(['left', 'right'].map(prompt => tools.agent({ ...task, prompt })));
    const rows = await tools.agent_result({
      agent_id: [jobs[1].id, 'LEAD-2', 'missing', jobs[0].handle], wait: 'all', timeout_ms: 5000
    });
    return { jobs, rows };
  `, answer, answer);
  expect(jobs).toMatchObject([
    { handle: 'lead', status: 'running' },
    { handle: 'lead-2', status: 'running' },
  ]);
  expect(jobs[0].id).not.toBe(jobs[1].id);
  for (const job of jobs) expect(job).not.toHaveProperty('result');
  expect(rows).toMatchObject([
    { id: jobs[1].id, status: 'completed', result: 'checked right' },
    { id: 'missing', status: 'error', error: expect.stringContaining('missing') },
    { id: jobs[0].id, status: 'completed', result: 'checked left' },
  ]);
  for (const row of [...jobs, ...rows]) {
    for (const key of ['alias', 'timedOut', 'alreadyRead', 'sessionFile', 'partial']) expect(row).not.toHaveProperty(key);
    if (row.status !== 'error') expect(row).not.toHaveProperty('error');
  }
});

it('wait:any returns only fresh results, times out only the pending job and leaves it cancellable', async () => {
  const { script } = await setup();
  const running = Promise.withResolvers<void>();
  const worker: FauxResponseFactory = async (ctx, options) => {
    if (firstUserText(ctx) === 'slow') {
      running.resolve();
      await new Promise(resolve => options!.signal!.addEventListener('abort', resolve, { once: true }));
      return reply('discarded');
    }
    await running.promise;
    return reply('ready');
  };
  const { first, next, steer, stopped, read } = await script(`
    const jobs = await Promise.all(['slow', 'fast'].map(prompt => tools.agent({ ...task, prompt })));
    const agent_id = jobs.map(job => job.id);
    const first = await tools.agent_result({ agent_id, wait: 'any', timeout_ms: 5000 });
    const next = await tools.agent_result({ agent_id, wait: 'any', timeout_ms: 0 });
    const steer = await tools.agent_steer({ agent_id: 'lead', message: 'revise' });
    const stopped = await tools.agent_stop({ agent_id: 'lead' });
    const read = await tools.agent_result({ agent_id: 'lead-2' });
    return { first, next, steer, stopped, read };
  `, worker, worker);
  expect(first).toMatchObject([{ status: 'running' }, { status: 'completed', result: 'ready' }]);
  expect(first[0]).not.toHaveProperty('timedOut');
  expect(next).toMatchObject([{ status: 'running', timedOut: true }, { alreadyRead: true }]);
  expect(next[1]).not.toHaveProperty('timedOut');
  for (const row of [first[0], ...next]) expect(row).not.toHaveProperty('result');
  expect(steer).toStrictEqual({ id: first[0].id, status: 'sent' });
  expect(stopped).toMatchObject({ id: first[0].id, status: 'stopped', partial: true, stopReason: 'caller' });
  expect(JSON.stringify(stopped)).not.toContain('discarded');
  expect(read).toMatchObject({ id: first[1].id, result: 'ready', alreadyRead: true });
});

it('direct SDK controls steer live work, cancel queued work before inference and list without consuming', async () => {
  const { direct, faux, sessionManager } = await setup({ maxConcurrent: 1 });
  const started = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  faux.setResponses([
    async () => { started.resolve(); await release.promise; return reply('initial'); },
    ctx => reply(JSON.stringify(ctx.messages.at(-1)).includes('revise') ? 'revised' : 'missed'),
  ]);
  const [a, b] = await Promise.all([direct('agent', task), direct('agent', task)]);
  expect(a.structuredContent).toMatchObject({ status: 'running', handle: 'lead' });
  expect(b.structuredContent).toMatchObject({ status: 'queued', handle: 'lead-2' });
  await started.promise;
  try {
    const pending = await direct('agent_result', { agent_id: ['lead', 'lead-2'], wait: true, timeout_ms: 0 });
    expect(pending.structuredContent).toMatchObject([{ status: 'running', timedOut: true }, { status: 'queued', timedOut: true }]);
    const steer = await direct('agent_steer', { agent_id: 'LEAD', message: 'revise' });
    expect(steer.structuredContent).toStrictEqual({ id: expect.any(String), status: 'sent' });
    const stop = await direct('agent_stop', { agent_id: 'lead-2' });
    expect(stop.structuredContent).toMatchObject({ status: 'stopped', partial: true });
    expect(sessionManager.getEntries().filter(e => e.type === 'usage')).toEqual([]);
  } finally { release.resolve(); }
  await vi.waitFor(async () => {
    const list = await direct('agent_result');
    expect(listing(list.structuredContent)).toMatchObject([{ status: 'completed', result: 'revised' }, { status: 'stopped' }]);
    expect(JSON.stringify(list)).not.toContain('revised');
  });
  const one = await direct('agent_result', { agent_id: ['lead'], wait: 'any' });
  expect(one.structuredContent).toMatchObject([{ status: 'completed', result: 'revised' }]);
  expect(one.structuredContent).not.toHaveProperty('0.alreadyRead');
  expect(faux.state.callCount).toBe(2);
});

it('retains structured usage in Code Mode when parent accounting is disabled', async () => {
  const { script, sessionManager } = await setup({ reportUsage: false });
  const { job, fetched, list, path } = await script(`
    const job = await tools.agent({ ...task, run_in_background: false });
    const fetched = await tools.agent_result({ agent_id: job.id });
    const file = await tools.agent_result({});
    const list = JSON.parse(await tools.read({ path: file.path }));
    return { job, fetched, list: [list], path: file.path };
  `, reply('done'));
  expect(existsSync(path)).toBe(false);
  expect(job.usage.totalTokens).toBeGreaterThan(0);
  for (const row of [job, fetched, ...list]) {
    expect(row).toMatchObject({ id: job.id, usage: job.usage, ownUsage: job.usage });
  }
  expect(list).toHaveLength(1);
  expect(sessionManager.getEntries().filter(e => e.type === 'usage')).toEqual([]);
});

it('requires a profile only when creating a conversation', async () => {
  const { direct, script } = await setup();
  const args = { prompt: 'recheck', description: 'continue' };
  expect((await direct('agent', args)).structuredContent).toMatchObject({ status: 'error', error: expect.stringContaining('subagent_type') });
  const { first, next } = await script(`
    const first = await tools.agent({ ...task, run_in_background: false });
    const next = await tools.agent({ resume: first.id, description: 'continue', prompt: 'recheck', run_in_background: false });
    return { first, next };
  `, reply('first'), reply('second'));
  expect(next).toMatchObject({ id: first.id, type: 'audit', model: 'faux/reviewer', result: 'second' });
});

it('does not send an old completion pointing at a resumed ID after the tool batch', async () => {
  const { script } = await setup();
  const answer = await script(`
    const first = await tools.agent({ ...task, run_in_background: true });
    for (let i = 0; i < 100; i++) {
      const { path } = await tools.agent_result({});
      const row = JSON.parse(await tools.read({ path }));
      if (row?.status === 'completed') break;
      await tools.read({ path: '.pi/subagents.json' });
    }
    const next = await tools.agent({ resume: first.id, description: 'continue', prompt: 'next', run_in_background: false });
    return { reused: next.id === first.id, result: next.result };
  `, reply('prior'.repeat(600)), reply('new answer'));
  expect(answer).toEqual({ reused: true, result: 'new answer' });
});

it('gates parent history, resumes by handle and exports only visible child history inside QuickJS', async () => {
  const { script, sessionManager } = await setup();
  sessionManager.appendCustomMessageEntry('private', 'HIDDEN_PARENT', false);
  const grants: boolean[] = [], contexts: string[] = [];
  const child = (stage: string): FauxResponseFactory => ctx => {
    grants.push(tools(ctx).includes('parent_history'));
    contexts.push(JSON.stringify(ctx.messages));
    return stage === 'granted' ? callTool('parent_history') : reply([fauxThinking('HIDDEN_CHILD'), fauxText(stage)]);
  };
  let parentHistory = '';
  const { first, resumed, file, rows } = await script(`
    const first = await tools.agent({ ...task, run_in_background: false, thinking: 'high' });
    const resumed = await tools.agent({ ...task, resume: 'LEAD', prompt: 'again', run_in_background: false,
      inherit_context: true, subagent_type: 'Plan', model: 'faux/parent', thinking: 'off' });
    const file = await tools.agent_history({ agent_id: 'lead' });
    const rows = (await tools.read({ path: file.path })).trim().split('\\n').map(JSON.parse);
    await tools.agent({ ...task, inherit_context: true, run_in_background: false });
    return { first, resumed, file, rows };
  `, child('initial'), child('continued'), child('granted'), ctx => {
    parentHistory = readFileSync(JSON.parse(toolResults(ctx, 'parent_history')[0]).path, 'utf8');
    return reply('read');
  });
  expect(grants).toEqual([false, false, true]);
  expect(contexts.join('')).not.toContain('PARENT_ONLY');
  expect(contexts[1]).toContain('initial');
  expect(parentHistory).toContain('PARENT_ONLY');
  expect(parentHistory).not.toContain('HIDDEN_PARENT');
  expect(first).toMatchObject({ result: 'initial', inheritContext: false });
  expect(resumed).toMatchObject({ id: first.id, type: 'audit', model: 'faux/reviewer', thinking: 'high', result: 'continued', inheritContext: false });
  expect(file).toStrictEqual({ path: expect.any(String), count: 4 });
  expect(rows.map((row: { text: string }) => row.text)).toEqual(['inspect', 'initial', 'again', 'continued']);
  expect(JSON.stringify({ first, resumed, rows })).not.toContain('HIDDEN_CHILD');
  expect(existsSync(file.path)).toBe(false);
});

it('rejects a registered but unauthorized model before inference and returns structured errors to scripts', async () => {
  const { direct, script, faux } = await setup();
  const denied = await direct('agent', { ...task, model: 'faux/parent' });
  expect(denied.isError).toBe(true);
  expect(denied.structuredContent).toStrictEqual({ status: 'error', error: expect.stringMatching(/not allowed.*faux\/parent.*faux\/reviewer/i) });
  expect(faux.state.callCount).toBe(0);
  const out = await script(`
    const denied = await tools.agent({ ...task, model: 'faux/parent' });
    const missing = await tools.agent_result({ agent_id: 'lead' });
    return { denied, missing, list: await tools.agent_result({}) };
  `);
  expect(out).toStrictEqual({ denied: denied.structuredContent, list: { path: expect.any(String), count: 0 },
    missing: { id: 'lead', status: 'error', error: expect.stringContaining('lead') } });
});
