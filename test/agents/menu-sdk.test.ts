import { contentText, fauxAssistantMessage, fauxProvider, fauxToolCall, type Context } from '@earendil-works/pi-ai';
import { createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager } from '@earendil-works/pi-coding-agent';
import { expect, it, onTestFinished, vi } from 'vitest';
import { Agents } from '../../src/agents/agents.ts';
import agents from '../../src/agents/index.ts';
import { collect, listing, project, start, toolResults } from './helpers/print-mode-runner.ts';

async function setup(maxConcurrent: number) {
  const { cwd, agentDir, sessionDir, profile } = project({ maxConcurrent, rememberAgents: false });
  profile('worker', 'extensions: false\nskills: false');
  vi.stubEnv('HOME', agentDir).stubEnv('PI_CODING_AGENT_DIR', agentDir).stubEnv('PI_CODING_AGENT_SESSION_DIR', sessionDir);
  onTestFinished(() => vi.unstubAllEnvs());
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
  return { session, faux, launch, last, menu, notify, app: () => spawn.mock.contexts[0] as Agents };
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
