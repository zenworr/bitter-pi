import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import {
  fauxAssistantMessage as reply,
  fauxProvider,
  fauxText,
  fauxThinking,
  fauxToolCall,
  getCurrentSystemPrompt,
  getCurrentTools,
  type FauxResponseFactory,
  type FauxResponseStep,
} from '@earendil-works/pi-ai';
import {
  createAgentSession,
  createCodemodeExtension,
  DefaultResourceLoader,
  ModelRuntime,
  SessionManager,
  SettingsManager,
} from '@earendil-works/pi-coding-agent';
import { expect, it, onTestFinished, vi } from 'vitest';
import agents from '../../extensions/agents.ts';
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import system from '../../extensions/system.ts';
import { listing, runAgent, firstUserText, project, tools, toolResults } from './helpers/print-mode-runner.ts';

const task = { subagent_type: 'audit', prompt: 'inspect', description: 'review', name: 'Lead' };
const callTool = (name: string, args = {}) => reply(fauxToolCall(name, args), { stopReason: 'toolUse' });

async function setup(settings = {}, withSystem = false) {
  const { cwd, agentDir, profile, sessionDir } = project({ maxConcurrent: 2, ...settings });
  profile('audit', 'model: [faux/reviewer]\ntools: read\nextensions: false\nskills: false');
  profile('append', 'tools: read\nprompt_mode: append');
  if (withSystem) profile('delegate', 'allowed_subagents: all\nprompt_mode: append\ndisallowed_tools: processes');
  if (withSystem) profile('editor', 'tools: read, edit\nprompt_mode: append\nextensions: false');
  writeFileSync(agentDir + '/settings.json', JSON.stringify({ defaultTools: ['+codemode'] }));
  const previous = process.cwd();
  onTestFinished(() => {
    process.chdir(previous);
    vi.unstubAllEnvs();
  });
  process.chdir(cwd);
  vi.stubEnv('HOME', agentDir)
    .stubEnv('PI_CODING_AGENT_DIR', agentDir)
    .stubEnv('PI_CODING_AGENT_SESSION_DIR', sessionDir)
    .stubEnv('PI_OFFLINE', '1');
  const faux = fauxProvider({ models: [{ id: 'parent' }, { id: 'reviewer', reasoning: true }] });
  const modelRuntime = await ModelRuntime.create({ refreshOnCreate: false, modelsPath: null });
  modelRuntime.registerNativeProvider(faux.provider);
  await modelRuntime.setRuntimeApiKey('faux', 'test');
  await modelRuntime.refresh({ allowNetwork: false });
  const settingsManager = SettingsManager.inMemory(
    { defaultTools: ['+codemode'], retry: { enabled: false } },
    { projectTrusted: true }
  );
  const policy = (pi: ExtensionAPI) => {
    pi.on('before_agent_start', ({ systemPromptOptions }) => {
      systemPromptOptions.promptGuidelines.push('Parent-only policy.');
    });
  };
  const resourceLoader = new DefaultResourceLoader({
    cwd,
    agentDir,
    settingsManager,
    extensionFactories: [agents, createCodemodeExtension(), ...(withSystem ? [system, policy] : [])],
    noContextFiles: true,
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
  });
  await resourceLoader.reload();
  const sessionManager = SessionManager.inMemory(cwd);
  const { session } = await createAgentSession({
    cwd,
    agentDir,
    settingsManager,
    resourceLoader,
    sessionManager,
    modelRuntime,
    model: faux.getModel(),
  });
  onTestFinished(async () => {
    try {
      await session.extensionRunner.emit({ type: 'session_shutdown', reason: 'quit' });
    } finally {
      session.dispose();
    }
  });
  await session.bindExtensions({});
  let seq = 0;
  const direct = (name: string, args = {}) => {
    const id = `direct-${++seq}`;
    return session
      .getToolDefinition(name)!
      .execute(id, args, undefined, undefined, session.extensionRunner.createToolContext(id, undefined));
  };
  // Only the two outer calls belong to the parent. Inspect QuickJS output, not nested SDK events.
  async function script(code: string, ...children: FauxResponseStep[]) {
    faux.setResponses([
      callTool('codemode', {
        code: `const task = ${JSON.stringify(task)};
    const run=async args=>{ const {id}=await tools.agent_run(args);return (await tools.wait({completionOf:id})).results[0]; };
    ${code}`,
      }),
      ...children,
      reply('done'),
    ]);
    await session.prompt('PARENT_ONLY');
    const [output] = toolResults(session, 'codemode');
    expect(output, output).toMatch(/^Script completed/);
    expect(session.getLastAssistantText(), output).toBe('done');
    expect(faux.state.callCount).toBe(2 + children.length);
    expect(session.messages.some(m => m.role === 'custom' && m.customType === 'bitter-pi:mail')).toBe(false);
    return JSON.parse(output.split('Output:\n')[1]);
  }
  return { direct, script, faux, agentDir, profile, sessionManager, runner: session.extensionRunner, session };
}

it.each([true, false])('applies active cache economics to the idle caller only until completion (notify: %s)', async notify => {
  const { direct, faux, session, sessionManager } = await setup();
  session.model!.promptCache = { short: 11, long: 11 }; // Pi checks after one second.
  session.model!.cost = { input: 10, output: 10, cacheRead: 0.1, cacheWrite: 10 };
  const entered = Promise.withResolvers<void>();
  const gate = Promise.withResolvers<void>();
  const caps: (number | undefined)[] = [];
  faux.setResponses([
    reply('idle'),
    async () => { entered.resolve(); await gate.promise; return reply('finished'); },
    (_, opts) => { caps.push(opts?.maxTokens); return reply('x'); },
  ]);
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  try {
    await session.prompt('a'.repeat(40_000));
    expect(session.cacheWarmingStatus?.decision).toMatchObject({ phase: 'idle', action: 'stop' });
    const { id } = (await direct('agent_run', { ...task, notify })).structuredContent as { id: string };
    await entered.promise;
    await vi.advanceTimersByTimeAsync(1000);
    expect(caps).toEqual(notify ? [1] : []);
    const entries = sessionManager.getBranch().filter(e => e.type === 'usage' && e.kind === 'cache_warm');
    expect(entries).toHaveLength(notify ? 1 : 0);
    const collected = direct('wait', { completionOf: id });
    gate.resolve();
    await collected;
    await vi.advanceTimersByTimeAsync(1000);
    expect(session.cacheWarmingStatus?.state).toBe('inactive');
    expect(faux.state.callCount).toBe(notify ? 3 : 2);
  } finally { gate.resolve(); vi.useRealTimers(); }
});

it.each([true, false])('keeps generated tool guidance aligned with the actual grant (isolated: %s)', async isolated => {
  const { direct, faux, session } = await setup();
  let content = '',
    available: string[] = [];
  faux.setResponses([
    ctx => {
      available = tools(ctx);
      content = getCurrentSystemPrompt(ctx.messages);
      return reply('ok');
    },
  ]);
  const result = await runAgent(session, { ...task, subagent_type: 'append', isolated });
  expect(result).toMatchObject({ result: 'ok' });
  expect(available.includes('codemode')).toBe(!isolated);
  expect(content.includes('Use codemode to batch')).toBe(!isolated);
  expect(content).toContain('Use read to examine files');
  expect(content).not.toContain('Use edit for targeted changes');
});

it.each([true, false])('System describes only the append child’s own tools (isolated: %s)', async isolated => {
  const { script } = await setup({}, true);
  let content = '';
  const result = await script(
    `return await run({ ...task, subagent_type: 'append', notify: false, isolated: ${isolated} });`,
    ctx => {
      content = getCurrentSystemPrompt(ctx.messages);
      return reply('checked');
    }
  );
  expect(result.result).toBe('checked');
  expect(content).toContain('You are a coding agent running inside Pi.');
  expect(content).toContain('Parent-only policy.');
  expect(content).toContain('docs/extensions.md');
  expect(content.includes('Code Mode runs')).toBe(!isolated);
  expect(content).not.toMatch(/oldText|Subagents are separate|PI_\*/);
});

it.each([true, false])(
  'keeps policy and docs without repeating edit constraints (isolated: %s)',
  async isolated => {
    const { script } = await setup({}, true);
    let content = '';
    await script(`return await run({ ...task, subagent_type: 'editor', notify: false, isolated: ${isolated} });`, ctx => {
      content = getCurrentSystemPrompt(ctx.messages);
      expect(tools(ctx)).toContain('edit');
      return reply('checked');
    });
    expect(content).toContain('Parent-only policy.');
    expect(content).toContain('docs/extensions.md');
    expect(content).not.toContain('oldText');
    expect(content).not.toContain('Subagents are separate');
  }
);

it('omits isolated edit guidance when the CLI limits the child to read', async () => {
  const { script } = await setup({}, true);
  const argv = process.argv;
  onTestFinished(() => {
    process.argv = argv;
  });
  process.argv = [process.execPath, 'pi', '--tools', 'read,agent_run'];
  let content = '';
  await script("return await run({ ...task, subagent_type: 'editor', notify: false, isolated: true });", ctx => {
    content = getCurrentSystemPrompt(ctx.messages);
    expect(tools(ctx)).toEqual(['read']);
    return reply('checked');
  });
  expect(content).toContain('Parent-only policy.');
  expect(content).not.toContain('oldText');
});

it('reports CLI vetoes before queue admission, without exposing excluded history later', async () => {
  const { direct, faux, sessionManager, profile } = await setup({ maxConcurrent: 1 });
  profile('editor', 'tools: read, edit');
  sessionManager.appendMessage({ role: 'user', content: 'PRIVATE', timestamp: 0 });
  const argv = process.argv;
  onTestFinished(() => { process.argv = argv; });
  const busy = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  let input = '', selected: string[] = [];
  faux.setResponses([
    async () => { busy.resolve(); await release.promise; return reply('done'); },
    ctx => { input = firstUserText(ctx); selected = tools(ctx); return reply('checked'); },
  ]);
  await direct('agent_run', { ...task, notify: false });
  try {
    await busy.promise;
    process.argv = [process.execPath, 'pi', '--exclude-tools', 'e*it,hist*'];
    const queued = await direct('agent_run', { ...task, subagent_type: 'editor', inherit_context: true, isolated: true, notify: false });
    const receipt = queued.structuredContent as { id: string };
    expect(receipt).toMatchObject({ state: 'queued', builtins: ['read'], profileUpdate: expect.stringContaining('pinned built-ins: read,edit') });
    const pending = await direct('wait', { completionOf: receipt.id, timeout_ms: 0 });
    expect(pending.structuredContent).toMatchObject({ results: [{ state: 'queued', inheritContext: false, builtins: ['read'] }] });
    process.argv = argv;
    release.resolve();
    const finished = await direct('wait', { completionOf: receipt.id });
    expect(finished.structuredContent).toMatchObject({ results: [{ result: 'checked', inheritContext: false, builtins: ['read'] }] });
    expect(input).toBe(task.prompt);
    expect(selected).toEqual(['read']);
  } finally { release.resolve(); }
});

it('advertises only the delegation profile the lead can actually launch', async () => {
  const { session, profile, faux } = await setup();
  profile('lead', 'extensions: false\nallowed_subagents: [Reader]');
  profile('one', 'name: Reader\nextensions: false');
  profile('two', 'name: reader\nextensions: false');
  let roster = '', rejected = '';
  faux.setResponses([
    ctx => {
      roster = getCurrentTools(ctx.messages).find(t => t.name === 'agent_run')!.description;
      return callTool('agent_run', { ...task, subagent_type: 'reader', notify: false });
    },
    ctx => { rejected = toolResults(ctx)[0]; return reply('checked'); },
  ]);
  expect(await runAgent(session, { ...task, subagent_type: 'lead' })).toMatchObject({ result: 'checked' });
  expect(rejected).toContain('Nested agent not allowed: reader');
  expect(roster).toContain('- Reader: one');
  expect(roster).not.toContain('- reader: two');
});

it('child defaults on disk can narrow queued access without reselecting the accepted profile', async () => {
  const { direct, faux, profile, agentDir, sessionManager } = await setup({ maxConcurrent: 1 });
  profile('editor', 'tools: read');
  sessionManager.appendMessage({ role: 'user', content: 'PRIVATE', timestamp: 0 });
  const busy = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  let input = '', selected: string[] = [];
  faux.setResponses([
    async () => { busy.resolve(); await release.promise; return reply('done'); },
    ctx => { input = firstUserText(ctx); selected = tools(ctx); return reply('checked'); },
  ]);
  await direct('agent_run', { ...task, notify: false });
  try {
    await busy.promise;
    const queued = await direct('agent_run', { ...task, subagent_type: 'editor', inherit_context: true, isolated: true, notify: false });
    const receipt = queued.structuredContent as { id: string };
    expect(receipt).toMatchObject({ state: 'queued', builtins: ['read'] });
    const pending = await direct('wait', { completionOf: receipt.id, timeout_ms: 0 });
    expect(pending.structuredContent).toMatchObject({ results: [{ state: 'queued', inheritContext: true }] });
    // An external edit without /reload. The child opens its own settings, not a new profile.
    profile('editor', 'tools: edit');
    writeFileSync(agentDir + '/settings.json', JSON.stringify({ defaultTools: ['-read', '-history', '+edit'] }));
    release.resolve();
    const finished = await direct('wait', { completionOf: receipt.id });
    expect(finished.structuredContent).toMatchObject({ results: [{ result: 'checked', inheritContext: false, builtins: ['read'] }] });
    expect(input).toBe(task.prompt);
    expect(selected).toEqual([]);
  } finally { release.resolve(); }
});

it('Pi reload stops both running and queued agents instead of restarting them', async () => {
  const { direct, faux, session } = await setup({ maxConcurrent: 1 });
  const busy = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  faux.setResponses([
    async (_, options) => {
      options!.signal!.addEventListener('abort', () => release.resolve(), { once: true });
      busy.resolve();
      await release.promise;
      return reply('interrupted');
    },
    reply('unexpected'),
  ]);
  try {
    const first = await direct('agent_run', { ...task, notify: false });
    await busy.promise;
    const second = await direct('agent_run', { ...task, notify: false });
    expect(second.structuredContent).toMatchObject({ state: 'queued' });
    await session.reload();
    const rows = listing((await direct('processes')).structuredContent).filter(r => r.kind === 'agent');
    expect(rows).toMatchObject([first, second].map(r => ({
      id: (r.structuredContent as { id: string }).id, state: 'stopped', stopReason: 'session_end', saved: true,
    })));
    expect(faux.state.callCount).toBe(1);
  } finally { release.resolve(); }
});

it('keeps late parent policy when a queued append worker starts after settlement', async () => {
  const { direct, faux, session } = await setup({ maxConcurrent: 1 }, true);
  session.extensionRunner.setUIContext(undefined, 'rpc'); // End the parent turn without draining workers.
  const busy = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  let content = '';
  faux.setResponses([
    async () => { busy.resolve(); await release.promise; return reply('done'); },
    callTool('agent_run', { ...task, subagent_type: 'append', notify: false }),
    reply('queued'),
    ctx => { content = getCurrentSystemPrompt(ctx.messages); return reply('checked'); },
  ]);
  await direct('agent_run', { ...task, notify: false });
  try {
    await busy.promise;
    await session.prompt('Delegate');
  } finally { release.resolve(); }
  const receipt = JSON.parse(toolResults(session)[0]);
  expect(receipt.state).toBe('queued');
  await direct('wait', { completionOf: receipt.id });
  expect(content.match(/Parent-only policy\./g)).toHaveLength(1);
  expect(content.match(/<active_agent .*?\/>/g)).toEqual(['<active_agent name="append"/>']);
});

it.each([true, false])('inherits policy, not the resumed lead’s identity or tools (System: %s)', async withSystem => {
  const { script, session, profile, faux } = await setup({}, withSystem);
  profile('lead', 'prompt_mode: append\nallowed_subagents: append', 'Lead policy.');
  const first = await script(`return await run({ ...task, subagent_type: 'lead', notify: false });`, reply('ready'));
  let lead = '', child = '', granted: string[] = [];
  faux.setResponses([
    ctx => {
      lead = getCurrentSystemPrompt(ctx.messages);
      return callTool('agent_run', { ...task, subagent_type: 'append', notify: false });
    },
    ctx => callTool('wait', { completionOf: JSON.parse(toolResults(ctx)[0]).id }),
    ctx => { child = getCurrentSystemPrompt(ctx.messages); granted = tools(ctx); return reply('checked'); },
    ctx => reply(JSON.parse(toolResults(ctx, 'wait')[0]).results[0].result),
  ]);
  expect(await runAgent(session, { ...task, resume: first.id })).toMatchObject({ result: 'checked', invocation: 2 });
  expect(lead.match(/<active_agent .*?\/>/g)).toEqual(['<active_agent name="lead"/>']);
  expect(child.match(/<active_agent .*?\/>/g)).toEqual(['<active_agent name="append"/>']);
  expect(child.match(/Lead policy\.|append agent/g)).toEqual(['Lead policy.', 'append agent']);
  expect(child.match(/Parent-only policy\./g)?.length ?? 0).toBe(withSystem ? 1 : 0);
  expect(granted).not.toContain('agent_run');
  expect(child).not.toMatch(/Subagents are separate|Use edit for targeted changes/);
});

it('renders identity before configured extensions freeze the prompt, but respects an opaque replacement', async () => {
  const { agentDir, script, session, faux } = await setup({}, true);
  const addon = agentDir + '/extra.ts';
  writeFileSync(addon, `export default pi => {
    pi.on('before_agent_start', event => ({ systemPrompt: event.prompt === 'replace'
      ? 'Only this.' : event.systemPrompt + '\\n\\nExtra turn instructions.' }));
  }`);
  writeFileSync(agentDir + '/settings.json', JSON.stringify({ extensions: [addon] }));
  let lead = '', child = '', replacement = '';
  const result = await script(`return await run({ ...task, subagent_type: 'delegate', notify: false });`,
    ctx => {
      lead = getCurrentSystemPrompt(ctx.messages);
      return callTool('agent_run', { ...task, subagent_type: 'append', notify: false });
    },
    ctx => callTool('wait', { completionOf: JSON.parse(toolResults(ctx)[0]).id }),
    ctx => { child = getCurrentSystemPrompt(ctx.messages); return reply('checked'); },
    ctx => reply(JSON.parse(toolResults(ctx, 'wait')[0]).results[0].result));
  expect(result.result).toBe('checked');
  for (const [name, content] of [['delegate', lead], ['append', child]]) {
    expect(content.match(/<active_agent .*?\/>/g)).toEqual([`<active_agent name="${name}"/>`]);
    for (const marker of ['# Environment', 'Your final answer is returned', 'Extra turn instructions.', 'Parent-only policy.'])
      expect(content.split(marker)).toHaveLength(2);
  }
  faux.setResponses([ctx => { replacement = getCurrentSystemPrompt(ctx.messages); return reply('checked'); }]);
  await runAgent(session, { ...task, subagent_type: 'append', prompt: 'replace' });
  expect(replacement).toBe('Only this.');
});

it('uses System for a profile launched from the idle /agents menu', async () => {
  const { runner, faux } = await setup({}, true);
  const ctx = runner.createCommandContext();
  const ui = {
    ...ctx.ui,
    editor: async () => 'check',
    select: async (_: string, rows: string[]) => rows.find(s => s.startsWith('append ')) ?? 'Start agent',
  };
  let prompt = '';
  faux.setResponses([
    request => {
      prompt = getCurrentSystemPrompt(request.messages);
      return reply('checked');
    },
  ]);
  await runner.getCommand('agents')!.handler('', { ...ctx, mode: 'rpc', hasUI: true, ui });
  await vi.waitFor(() => expect(prompt).toContain('You are a coding agent running inside Pi.'), { timeout: 3000 });
  expect(prompt).toContain('docs/extensions.md');
  expect(prompt).not.toContain('Use edit for targeted changes');
});

it('waits in requested order, preserves duplicate labels and rejects invalid selections atomically', async () => {
  const { script } = await setup();
  // Neither slot may be released before both launch receipts have been issued.
  const both = Promise.withResolvers<void>();
  let started = 0;
  const answer: FauxResponseFactory = async ctx => {
    if (++started === 2) both.resolve();
    await both.promise;
    return reply(`checked ${firstUserText(ctx)}`);
  };
  const { jobs, rows, errors } = await script(
    `
    const jobs=await Promise.all(['left','right'].map(prompt=>tools.agent_run({...task,prompt})));
    const errors=[];
    for (const bad of ['Lead','missing']) {
      try { await tools.wait({completionOf:[jobs[0].id,bad]}); } catch(e) {errors.push(String(e))}
    }
    const {results}=await tools.wait({completionOf:[jobs[1].id,jobs[0].id],mode:'all',timeout_ms:5000});
    return {jobs,rows:results,errors};`,
    answer,
    answer
  );
  expect(jobs[0].id).not.toBe(jobs[1].id);
  for (const [i, job] of jobs.entries()) expect(job).toEqual({
    id: expect.any(String), invocation: 1, state: 'running', freeSlots: 1 - i, slotLimit: 2, depth: 1, maxDepth: null, builtins: ['read'],
  });
  expect(rows).toMatchObject([
    { id: jobs[1].id, state: 'completed', name: 'Lead', result: 'checked right' },
    { id: jobs[0].id, state: 'completed', name: 'Lead', result: 'checked left' },
  ]);
  expect(errors).toEqual([expect.stringContaining('Lead'), expect.stringContaining('missing')]);
  for (const row of rows) expect(row).not.toHaveProperty('sessionFile');
});

it('any includes already finished results; a timed wait leaves the slow process cancellable', async () => {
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
  const { first, next, timeout, sent, stopped, bounce } = await script(
    `
    const jobs=await Promise.all(['slow','fast'].map(prompt=>tools.agent_run({...task,prompt})));
    const completionOf=jobs.map(j=>j.id);
    const first=await tools.wait({completionOf,mode:'any'});
    const next=await tools.wait({completionOf,mode:'any',timeout_ms:0});
    const timeout=await tools.wait({completionOf,timeout_ms:1});
    const sent=await tools.send({to:jobs[0].id,input:'revise'});
    await tools.stop({id:jobs[0].id});
    const stopped=await tools.wait({completionOf});
    const {message:bounce}=await tools.wait({messageFrom:jobs[0].id,timeout_ms:0});
    return {first,next,timeout,sent,stopped,bounce};`,
    worker,
    worker
  );
  for (const r of [first, next, timeout])
    expect(r.results).toMatchObject([{ state: 'running' }, { state: 'completed', result: 'ready' }]);
  expect([first.event, next.event, timeout.event]).toEqual(['ready', 'ready', 'timeout']);
  expect(sent).toEqual({ id: first.results[0].id, timestamp: expect.any(Number) });
  expect(bounce).toEqual({ from: sent.id, invocation: 1, timestamp: expect.any(Number),
    undelivered: { timestamp: sent.timestamp, reason: 'stopped' } });
  expect(stopped.results[0]).toMatchObject({ state: 'stopped', partial: true, stopReason: 'caller' });
  expect(JSON.stringify(stopped)).not.toContain('discarded');
});

it('sends during a request, cancels queued work before inference and lists without consuming', async () => {
  const { direct, faux, sessionManager } = await setup({ maxConcurrent: 1 });
  const started = Promise.withResolvers<void>(),
    release = Promise.withResolvers<void>();
  faux.setResponses([
    async () => {
      started.resolve();
      await release.promise;
      return reply('initial');
    },
    ctx => reply(JSON.stringify(ctx.messages.at(-1)).includes('revise') ? 'revised' : 'missed'),
  ]);
  const jobs = await Promise.all([1, 2].map(() => direct('agent_run', { ...task, notify: false })));
  for (const [i, job] of jobs.entries()) {
    expect(job.structuredContent).toEqual({
      id: expect.any(String), invocation: 1, state: i ? 'queued' : 'running', freeSlots: 0, slotLimit: 1, depth: 1, maxDepth: null, builtins: ['read'],
    });
    expect(job.content).toEqual([{ type: 'text', text: JSON.stringify(job.structuredContent) }]);
  }
  const [a, b] = jobs.map(j => (j.structuredContent as { id: string }).id);
  await started.promise;
  try {
    const pending = await direct('wait', { completionOf: [a, b], timeout_ms: 0 });
    expect(pending.structuredContent).toMatchObject({
      event: 'timeout',
      results: [{ state: 'running' }, { state: 'queued' }],
    });
    const sent = await direct('send', { to: a, input: 'revise' });
    expect(sent.structuredContent).toStrictEqual({ id: a, timestamp: expect.any(Number) });
    await direct('stop', { id: b });
    expect(sessionManager.getEntries().filter(e => e.type === 'usage')).toEqual([]);
  } finally {
    release.resolve();
  }
  await vi.waitFor(async () => {
    const list = await direct('processes');
    expect(listing(list.structuredContent).filter(r => r.kind === 'agent')).toMatchObject([
      { state: 'completed', result: 'revised' },
      { state: 'stopped' },
    ]);
    expect(JSON.stringify(list)).not.toContain('revised');
  });
  const one = await direct('wait', { completionOf: a, mode: 'any' });
  expect(one.structuredContent).toMatchObject({ results: [{ state: 'completed', result: 'revised', earlierAnswers: ['initial'] }] });
  expect(faux.state.callCount).toBe(2);
});

it('retains structured usage in Code Mode when parent accounting is disabled', async () => {
  const { script, sessionManager } = await setup({ reportUsage: false });
  const { job, fetched, list, path } = await script(
    `
    const job=await run({...task,notify:false});
    const [fetched]=(await tools.wait({completionOf:job.id})).results;
    const {path}=await tools.processes();
    const list=(await tools.read({path})).trim().split('\\n').map(JSON.parse).filter(r=>r.kind==='agent');
    return {job,fetched,list,path};`,
    reply('done')
  );
  expect(existsSync(path)).toBe(false);
  expect(job.usage.totalTokens).toBeGreaterThan(0);
  for (const row of [job, fetched, ...list])
    expect(row).toMatchObject({ id: job.id, usage: job.usage, ownUsage: job.usage });
  expect(list).toHaveLength(1);
  expect(sessionManager.getEntries().filter(e => e.type === 'usage')).toEqual([]);
});

it('requires a profile only when creating a conversation and binds completion to its invocation', async () => {
  const { direct, script } = await setup();
  await expect(direct('agent_run', { prompt: 'recheck', description: 'continue' })).rejects.toThrow('subagent_type');
  const { first, next } = await script(
    `
    const first=await run(task);
    const next=await run({resume:first.id,description:'continue',prompt:'recheck'});
    return {first,next};`,
    reply('first'),
    reply('second')
  );
  expect(first).toMatchObject({ invocation: 1, result: 'first', invokedAt: first.createdAt });
  expect(next).toMatchObject({
    id: first.id,
    invocation: 2,
    createdAt: first.createdAt,
    type: 'audit',
    model: 'faux/reviewer',
    result: 'second',
  });
  expect(next.invokedAt).toBeGreaterThanOrEqual(first.invokedAt);
});

it('leaves explicit mail queued while completing a strict wait and consuming the notice', async () => {
  const { script, sessionManager } = await setup();
  const { answer, mail, closed } = await script(
    `
    const a=await tools.agent_run(task);
    const answer=await tools.wait({completionOf:a.id});
    const mail=await tools.wait({messageFrom:a.id});
    const closed=await tools.wait({messageFrom:a.id});
    return {answer,mail,closed};`,
    callTool('send', { to: sessionManager.getSessionId(), input: 'question' }),
    reply('complete')
  );
  expect(mail).toMatchObject({ event: 'ready', message: { from: answer.results[0].id, invocation: 1, input: 'question' } });
  expect(answer.results[0].result).toBe('complete');
  expect(closed.event).toBe('closed');
});

it.each([false, true])('shares only permitted parent snapshots (isolated: %s)', async isolated => {
  const { session, sessionManager, agentDir, profile, faux } = await setup();
  profile('restricted', 'tools: read\ndisallowed_tools: history');
  const kept = sessionManager.appendMessage({ role: 'user', content: 'ORIGINAL', timestamp: 0 });
  sessionManager.appendCompaction('PARENT_SUMMARY', kept, 10);
  sessionManager.appendContextEdit(kept, { content: 'PARENT_EDIT' });
  const argv = process.argv;
  onTestFinished(() => { process.argv = argv; });
  async function check(allowed: boolean, args: string[], defaults: string[] = [], subagent_type = 'audit') {
    process.argv = [process.execPath, 'pi', ...args];
    writeFileSync(agentDir + '/settings.json', JSON.stringify({ defaultTools: defaults }));
    let input = '', history = false;
    faux.setResponses([ctx => {
      input = firstUserText(ctx);
      history = tools(ctx).includes('history');
      return reply('checked');
    }]);
    const result = await runAgent(session, { ...task, isolated, inherit_context: true, subagent_type });
    expect(result).toMatchObject({ result: 'checked' });
    expect(history).toBe(allowed && !isolated);
    expect(input).toBe(allowed && isolated
      ? '# Parent Conversation Context\n[Summary]: PARENT_SUMMARY\n\n[User]: PARENT_EDIT\n\n---\n# Your Task (below)\ninspect'
      : 'inspect');
    expect(result.inheritContext).toBe(allowed);
  }
  await check(true, []);
  await check(false, ['--exclude-tools', 'history']);
  await check(false, ['--exclude-tools', 'h*st*y']);
  await check(false, [], ['-history']);
  await check(true, [], ['-history', '+history']);
  await check(true, ['--tools', '+history'], ['-history']);
  await check(false, ['--tools', '+history', '--exclude-tools', 'hist*']);
  await check(false, ['--tools', 'agent_run,read']);
  await check(true, ['--no-tools', '--tools', 'agent_run,hist*']);
  await check(false, ['--no-tools', '--tools', '+agent_run']);
  await check(true, ['--tools', '-history,+history']);
  await check(false, ['--tools', '+history'], [], 'restricted');
});

it('keeps the child’s parent-history and process files across automatic retry, until settlement', async () => {
  const { session, sessionManager, agentDir, faux } = await setup();
  writeFileSync(agentDir + '/settings.json', JSON.stringify({ retry: { enabled: true, baseDelayMs: 1 } }));
  sessionManager.appendMessage({ role: 'user', content: 'parent text', timestamp: 0 });
  let path = '', contents = '', processes = '', peers = '';
  faux.setResponses([
    reply([fauxToolCall('history', { id: sessionManager.getSessionId() }), fauxToolCall('processes', {})], { stopReason: 'toolUse' }),
    ctx => {
      path = JSON.parse(toolResults(ctx, 'history')[0]).path;
      processes = JSON.parse(toolResults(ctx, 'processes')[0]).path;
      return reply([], { stopReason: 'error', errorMessage: '529 overloaded' });
    },
    () => {
      contents = readFileSync(path, 'utf8');
      peers = readFileSync(processes, 'utf8');
      return reply('checked');
    },
  ]);
  const result = await runAgent(session, { ...task, inherit_context: true });
  expect(result).toMatchObject({ result: 'checked' });
  expect(contents).toContain('parent text');
  expect(peers).toContain(result.id);
  expect(existsSync(path)).toBe(false);
  expect(existsSync(processes)).toBe(false);
});

it.each([
  ['restricted', true],
  ['delegate', true],
  ['delegate', false],
])('gates the "parent" history alias without process discovery (%s, inherit_context: %s)', async (subagent_type, inherit_context) => {
  const { session, sessionManager, profile, faux } = await setup({}, true);
  profile('restricted', 'tools: read\nextensions: false\ndisallowed_tools: processes');
  sessionManager.appendMessage({ role: 'user', content: 'SHARED_AT_LAUNCH', timestamp: 0 });
  const parentId = sessionManager.getSessionId();
  let request = '', hint = '', available: string[] = [];
  const outputs: string[] = [];
  faux.setResponses([
    ctx => {
      request = JSON.stringify(ctx);
      available = tools(ctx);
      hint = getCurrentTools(ctx.messages).find(t => t.name === 'history')?.parameters.properties?.id?.description ?? '';
      // Written after launch, so it must stay outside the grant.
      sessionManager.appendMessage({ role: 'user', content: 'AFTER_LAUNCH', timestamp: 0 });
      return reply([fauxToolCall('history', { id: 'parent' }), fauxToolCall('history', { id: parentId })], { stopReason: 'toolUse' });
    },
    ctx => {
      for (const output of toolResults(ctx, 'history'))
        outputs.push(inherit_context ? readFileSync(JSON.parse(output).path, 'utf8') : output);
      return reply('checked');
    },
  ]);
  const result = await runAgent(session, { ...task, subagent_type, inherit_context });
  expect(result).toMatchObject({ result: 'checked', inheritContext: inherit_context });
  expect(available).toContain('history');
  expect(available).not.toContain('processes');
  expect(request).not.toContain(parentId);
  expect(hint).toContain('your own delegate');
  expect(hint.includes('"parent"')).toBe(inherit_context);
  expect(hint.includes('parentId')).toBe(inherit_context);
  expect(hint.includes('shared with you')).toBe(inherit_context);
  if (inherit_context) {
    expect(outputs[0]).toContain('SHARED_AT_LAUNCH');
    expect(outputs[0]).not.toContain('AFTER_LAUNCH');
    expect(outputs[1]).toBe(outputs[0]);
  } else expect(outputs).toEqual([expect.stringContaining('unavailable'), expect.stringContaining('unavailable')]);
});

it('gates parent history, resumes by ID and exports only visible child history inside QuickJS', async () => {
  const { script, sessionManager } = await setup();
  sessionManager.appendCustomMessageEntry('private', 'HIDDEN_PARENT', false);
  const grants: boolean[] = [],
    contexts: string[] = [];
  const child =
    (stage: string): FauxResponseFactory =>
    ctx => {
      grants.push(tools(ctx).includes('history'));
      contexts.push(JSON.stringify(ctx.messages));
      return stage === 'granted'
        ? callTool('history', { id: sessionManager.getSessionId() })
        : reply([fauxThinking('HIDDEN_CHILD'), fauxText(stage)]);
    };
  let parentHistory = '';
  const { first, resumed, file, rows } = await script(
    `
    const first = await run({ ...task, notify: false, thinking: 'high' });
    const resumed = await run({ ...task, resume: first.id, prompt: 'again', notify: false,
      inherit_context: true, subagent_type: 'Plan', thinking: 'low' });
    const file = await tools.history({id:first.id});
    const rows = (await tools.read({ path: file.path })).trim().split('\\n').map(JSON.parse);
    await run({ ...task, inherit_context: true, notify: false });
    return { first, resumed, file, rows };
  `,
    child('initial'),
    child('continued'),
    child('granted'),
    ctx => {
      parentHistory = readFileSync(JSON.parse(toolResults(ctx, 'history')[0]).path, 'utf8');
      return reply('read');
    }
  );
  expect(grants).toEqual([false, false, true]);
  expect(contexts.join('')).not.toContain('PARENT_ONLY');
  expect(contexts[1]).toContain('initial');
  expect(parentHistory).toContain('PARENT_ONLY');
  expect(parentHistory).not.toContain('HIDDEN_PARENT');
  expect(first).toMatchObject({ result: 'initial', inheritContext: false });
  expect(resumed).toMatchObject({
    id: first.id,
    type: 'audit',
    model: 'faux/reviewer',
    thinking: 'low',
    result: 'continued',
    inheritContext: false,
  });
  expect(file).toStrictEqual({ path: expect.any(String), count: 4 });
  expect(rows.map((row: { text: string }) => row.text)).toEqual(['inspect', 'initial', 'again', 'continued']);
  expect(JSON.stringify({ first, resumed, rows })).not.toContain('HIDDEN_CHILD');
  expect(existsSync(file.path)).toBe(false);
});

it('rejects a registered but unauthorized model before inference and surfaces errors inside a script', async () => {
  const { direct, script, faux } = await setup();
  await expect(direct('agent_run', { ...task, model: 'faux/parent' })).rejects.toThrow(
    /not allowed.*faux\/parent.*faux\/reviewer/i
  );
  expect(faux.state.callCount).toBe(0);
  const out = await script(`
    const errors=[];
    for(const f of [()=>tools.agent_run({...task,model:'faux/parent'}),()=>tools.wait({completionOf:'lead'})]) {
      try { await f(); } catch(e){errors.push(String(e))}
    }
    return {errors,list:await tools.processes()};`);
  expect(out).toMatchObject({
    list: { count: 1 },
    errors: [expect.stringContaining('not allowed'), expect.stringContaining('lead')],
  });
});
