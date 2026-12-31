import { writeFileSync } from 'node:fs';
import { contentText, fauxAssistantMessage, fauxProvider, fauxToolCall, type Context } from '@earendil-works/pi-ai';
import { createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager } from '@earendil-works/pi-coding-agent';
import { expect, it, onTestFinished, vi } from 'vitest';
import { Agents } from '../../src/agents/agents.ts';
import agents from '../../src/agents/index.ts';
import { collect, execute, listing, project, start, toolResults } from './helpers/print-mode-runner.ts';

async function setup(maxConcurrent: number) {
  const { cwd, agentDir, sessionDir, profile } = project({ maxConcurrent, rememberAgents: false });
  profile('lead', 'allowed_subagents: [worker]\nskills: false');
  writeFileSync(`${agentDir}/settings.json`, JSON.stringify({ defaultTools: ['+codemode'] }));
  profile('worker', 'extensions: false\nskills: false');
  vi.stubEnv('HOME', agentDir).stubEnv('PI_CODING_AGENT_DIR', agentDir).stubEnv('PI_CODING_AGENT_SESSION_DIR', sessionDir);
  onTestFinished(() => { vi.unstubAllEnvs(); });
  const faux = fauxProvider();
  const modelRuntime = await ModelRuntime.create({ refreshOnCreate: false, modelsPath: null });
  modelRuntime.registerNativeProvider(faux.provider);
  await modelRuntime.setRuntimeApiKey('faux', 'test');
  const settingsManager = SettingsManager.inMemory({}, { projectTrusted: true });
  const resourceLoader = new DefaultResourceLoader({ cwd, agentDir, settingsManager, noExtensions: true,
    extensionFactories: [agents], noContextFiles: true, noSkills: true });
  await resourceLoader.reload();
  const { session } = await createAgentSession({ cwd, agentDir, settingsManager, resourceLoader,
    modelRuntime, model: faux.getModel(), sessionManager: SessionManager.inMemory(cwd) });
  const spawn = vi.spyOn(Agents.prototype, 'spawn');
  onTestFinished(async () => {
    spawn.mockRestore();
    await session.extensionRunner.emit({ type: 'session_shutdown', reason: 'quit' });
    session.dispose();
  });
  await session.bindExtensions({});
  const ctx = session.extensionRunner.createCommandContext();
  const notify = vi.fn();
  async function menu(row: string, action: string, text = '') {
    const editor = vi.fn(async () => text);
    const choices = [row, action];
    const select = vi.fn(async (_: string, rows: string[]) => {
      const choice = choices.shift()!;
      return rows.find(s => s.startsWith(choice));
    });
    await session.extensionRunner.getCommand('agents')!.handler('', { ...ctx, mode: 'rpc', hasUI: true,
      ui: { ...ctx.ui, editor, select, notify, confirm: async () => true } });
    return { actions: select.mock.calls[1][1], editor };
  }
  const launch = async (prompt: string, options = {}) => {
    await start(session, { subagent_type: 'worker', description: prompt, prompt, ...options });
    return last();
  };
  const last = () => spawn.mock.results.at(-1)!.value;
  return { session, agentDir, faux, launch, last, menu, notify, app: () => spawn.mock.contexts[0] as Agents };
}

const users = (ctx: Context) => ctx.messages.flatMap(m => m.role === 'user' ? [contentText(m.content)] : []);
function hold(answer = fauxAssistantMessage('done')) {
  const request = Promise.withResolvers<Context>(), release = Promise.withResolvers<void>();
  onTestFinished(() => release.resolve());
  return { request: request.promise, release: release.resolve, async respond(ctx: Context) {
    request.resolve(ctx);
    await release.promise;
    return answer;
  } };
}

it('keeps menu assignments out of a live sibling’s processes file on start and resume', async () => {
  const inspect = () => hold(fauxAssistantMessage(fauxToolCall('processes', {}), { stopReason: 'toolUse' }));
  const t = await setup(2), peer = inspect(), again = inspect(), finish = hold(), first = hold(), next = hold();
  t.faux.setResponses([peer.respond, first.respond, again.respond, next.respond, finish.respond]);
  const sibling = await t.launch('observe');
  await peer.request;
  for (const [run, before, after, row, action, text] of [
    [first, peer, again, 'worker ', 'Start agent', 'private start'],
    [next, again, finish, '2.', 'Resume', 'private resume'],
  ] as const) {
    await t.menu(row, action, text);
    const job = t.last();
    expect(users(await run.request).at(-1)).toBe(text);
    before.release();
    const observer = await after.request;
    const rows = listing(JSON.parse(toolResults(observer, 'processes').at(-1)!));
    expect(rows.find(r => r.id === job.id)).toMatchObject({ name: 'worker', description: 'worker', invocation: job.invocation });
    expect(JSON.stringify([observer.messages, rows])).not.toContain('private ');
    run.release();
    expect(await collect(t.session, job.id)).toMatchObject({ state: 'completed' });
  }
  finish.release();
  await sibling.done;
});

it('never parks isolated steering on a cancelled queued resume; running steering reaches the provider literally', async () => {
  const t = await setup(1), busy = hold(), resumed = hold();
  let received: string[] = [];
  t.faux.setResponses([fauxAssistantMessage('one'), busy.respond, resumed.respond, ctx => {
    received = users(ctx);
    return fauxAssistantMessage('updated');
  }]);
  const first = await t.launch('first', { isolated: true });
  await first.done;
  const blocker = await t.launch('busy');
  await busy.request;
  const queued = await t.launch('cancel', { resume: first.id });
  expect(queued.session).toBe(first.session);
  expect(queued.status).toBe('queued');
  const offered = await t.menu('1.', 'Message', 'stale menu');
  const accepted = t.app().steer(queued, 'stale direct');
  await t.menu('1.', 'Stop');
  await queued.done;
  expect(queued).toMatchObject({ status: 'stopped', stopReason: 'user', notify: false, notice: 'off' });
  busy.release();
  await blocker.done;
  const current = await t.launch('restart', { resume: first.id });
  await resumed.request;
  await t.menu('1.', 'Message', '/skill:literal');
  resumed.release();
  await current.done;
  expect(received).toEqual(['first', 'restart', '/skill:literal']);
  expect(current.result).toBe('updated');
  expect(offered.actions).toContain('Stop');
  expect(offered.editor).not.toHaveBeenCalled();
  expect(accepted).toBe(false);
  expect(t.notify).toHaveBeenCalledExactlyOnceWith('Message sent to worker');
});

it('queues isolated input synchronously so immediate cancellation clears it before resume', async () => {
  const t = await setup(1), running = hold(), next = hold();
  t.faux.setResponses([running.respond, next.respond]);
  const job = await t.launch('initial', { isolated: true });
  await running.request;
  expect(t.app().steer(job, 'cancelled steering')).toBe(true);
  expect(job.session!.agent.hasQueuedMessages()).toBe(true);
  t.app().stop(job);
  running.release();
  await job.done;
  expect(job.session!.agent.hasQueuedMessages()).toBe(false);
  const resumed = await t.launch('resume now', { resume: job.id });
  expect(users(await next.request)).toEqual(['initial', 'resume now']);
  next.release();
  await resumed.done;
  expect(resumed.result).toBe('done');
});

it('delivers queued menu input on the first request, but not after cancelling a queued warm resume', async () => {
  const t = await setup(1), busy = hold(), again = hold();
  const requests: string[][] = [];
  const capture = (ctx: Context) => { requests.push(users(ctx)); return fauxAssistantMessage('done'); };
  t.faux.setResponses([busy.respond, capture, again.respond, capture]);
  const blocker = await t.launch('busy');
  await busy.request;
  const job = await t.launch('initial');
  expect(job.status).toBe('queued');
  await t.menu('2.', 'Message', 'new requirement');
  busy.release();
  await Promise.all([blocker.done, job.done]);
  const next = await t.launch('busy again');
  await again.request;
  const cancelled = await t.launch('cancel', { resume: job.id });
  expect(cancelled.status).toBe('queued');
  await t.menu('1.', 'Message', 'do not replay');
  await t.menu('1.', 'Stop');
  expect(await execute(t.session, 'wait', { messageFrom: job.id, timeout_ms: 0 }))
    .toMatchObject({ message: { undelivered: { reason: 'stopped' } } });
  await cancelled.done;
  again.release();
  await next.done;
  const resumed = await t.launch('resume', { resume: job.id });
  await resumed.done;
  expect(requests).toEqual([['initial', 'new requirement'], ['initial', 'new requirement', 'resume']]);
  expect(t.notify).toHaveBeenCalledTimes(2);
});

const call = (name: string, args: Parameters<typeof fauxToolCall>[1]) => fauxAssistantMessage(fauxToolCall(name, args), { stopReason: 'toolUse' });

it('keeps menu corrections out of Code Mode inbox reads, including reads from the main session', async () => {
  const t = await setup(1);
  const running = hold(call('codemode', { code: `
    const from = await tools.wait({ messageFrom: '${t.session.sessionId}', timeout_ms: 0 });
    return [from, await tools.wait({ timeout_ms: 0 })];` }));
  const requests: Context[] = [];
  const capture = (ctx: Context) => { requests.push(ctx); return fauxAssistantMessage('done'); };
  t.faux.setResponses([running.respond, capture, capture, capture]);
  const job = await t.launch('review', { subagent_type: 'lead' });
  await running.request;
  await t.menu('1.', 'Message', '/skill:literal');
  await execute(t.session, 'send', { to: job.id, input: 'ordinary mail' });
  await t.menu('1.', 'Message', 'second correction');
  running.release();
  await job.done;
  expect(job.status).toBe('completed');
  const [script] = toolResults(requests[0], 'codemode');
  expect(JSON.parse(script.split('Output:\n')[1])).toMatchObject([
    { event: 'ready', message: { input: 'ordinary mail' } }, { event: 'timeout' },
  ]);
  expect(users(requests[0])).toContain('/skill:literal');
  expect(users(requests.at(-1)!).filter(s => !s.startsWith('[Pi]'))).toEqual(['review', '/skill:literal', 'second correction']);
});

it('stopping after delivery returns only the next unread correction, without replay on resume', async () => {
  const t = await setup(1), first = hold(), corrected = hold();
  let resumed: string[] = [];
  t.faux.setResponses([first.respond, corrected.respond, ctx => {
    resumed = users(ctx);
    return fauxAssistantMessage('done');
  }]);
  const job = await t.launch('initial');
  await first.request;
  await t.menu('1.', 'Message', 'delivered');
  first.release();
  expect(users(await corrected.request)).toEqual(['initial', 'delivered']);
  expect(job.lineage.box?.size).toBe(0);
  await t.menu('1.', 'Message', 'cancelled');
  const receipt = execute(t.session, 'wait', { messageFrom: job.id, timeout_ms: 1000 });
  await t.menu('1.', 'Stop');
  corrected.release();
  await job.done;
  expect(await receipt).toMatchObject({ message: { undelivered: { reason: 'stopped' } } });
  const next = await t.launch('resume', { resume: job.id });
  await next.done;
  expect(resumed).toEqual(['initial', 'delivered', 'resume']);
});

it.each(['direct', 'before wait', 'script', 'idle'])('delivers a correction to a lead with a held worker: %s', async mode => {
  const t = await setup(2), worker = hold(fauxAssistantMessage('worker result'));
  const launch = hold(call('agent_run', { subagent_type: 'worker', prompt: 'worker', description: 'worker', notify: false }));
  const seen: Context[] = [];
  const respond = async (ctx: Context) => {
    if (users(ctx)[0] === 'worker') return worker.respond(ctx);
    const { id } = JSON.parse(toolResults(ctx)[0]);
    const args = { completionOf: id, timeout_ms: 5000 };
    seen.push(ctx);
    if (seen.length === 1) {
      if (mode === 'before wait') await t.menu('1.', 'Message', 'redirect');
      if (mode === 'idle') return fauxAssistantMessage('waiting for worker');
      if (mode === 'script') return call('codemode', { code: `return await tools.wait(${JSON.stringify(args)})` });
    } else if (seen.length === 3 || mode === 'script') return fauxAssistantMessage('collected');
    return call('wait', args);
  };
  t.faux.setResponses([launch.respond, ...Array(4).fill(respond)]);
  const lead = await t.launch('lead', { subagent_type: 'lead' });
  await launch.request;
  launch.release();
  await worker.request;
  const child = t.last();
  try {
    if (mode === 'idle') await vi.waitFor(() => expect(lead.lineage.box?.changed).toBeDefined());
    else if (mode !== 'before wait') {
      await vi.waitFor(() => expect(child.lineage.listeners?.size).toBe(1));
      await execute(t.session, 'send', { to: lead.id, input: 'ordinary mail' });
      expect(child.lineage.listeners?.size).toBe(1);
    }
    if (mode !== 'before wait') await t.menu('1.', 'Message', 'redirect');
    if (mode === 'script') expect(child.lineage.listeners?.size).toBe(1);
    else {
      await vi.waitFor(() => expect(seen).toHaveLength(2));
      expect(users(seen[1])).toContain('redirect');
      if (mode !== 'idle') expect(toolResults(seen[1], 'wait')).toEqual(['Wait interrupted by user steering.']);
    }
  } finally { worker.release(); await lead.done; }
  expect(lead.result).toBe('collected');
  const last = seen.at(-1)!;
  expect(toolResults(last, mode === 'script' ? 'codemode' : 'wait').at(-1)).toContain('worker result');
  expect(users(last).filter(s => s === 'redirect')).toHaveLength(1);
  if (mode === 'direct' || mode === 'script') expect(users(last).filter(s => s.includes('ordinary mail'))).toHaveLength(1);
});

it.each(['failed', 'replaced'])('keeps unconfirmed menu input for warm resume: %s', async mode => {
  const t = await setup(1);
  if (mode === 'replaced') {
    writeFileSync(`${t.agentDir}/replace.ts`, `export default pi => {
      let once = true;
      pi.on('message_end', ({message}) => {
        if (once && message.role === 'user' && JSON.stringify(message.content).includes('correction')) {
          once = false;
          return { message: { ...message, content: 'changed by extension' } };
        }
      });
    }`);
    writeFileSync(`${t.agentDir}/settings.json`, JSON.stringify({ extensions: ['./replace.ts'] }));
  }
  const first = hold(mode === 'failed' ? fauxAssistantMessage([], { stopReason: 'error', errorMessage: 'invalid request' }) : undefined);
  const requests: string[][] = [];
  t.faux.setResponses([first.respond, ctx => { requests.push(users(ctx)); return fauxAssistantMessage('recovered'); }]);
  const job = await t.launch('review', { subagent_type: 'lead' });
  await first.request;
  await t.menu('1.', 'Message', 'correction');
  first.release();
  await job.done;
  expect(job.status).toBe('error');
  expect(job.lineage.box?.size).toBe(1);
  const resumed = await t.launch('resume', { resume: job.id });
  await resumed.done;
  expect(resumed.result).toBe('recovered');
  expect(requests).toHaveLength(1);
  expect(requests[0].filter(s => s === 'correction')).toHaveLength(1);
});
