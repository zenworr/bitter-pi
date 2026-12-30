import { fauxAssistantMessage, fauxToolCall } from '@earendil-works/pi-ai';
import { createEventBus } from '@earendil-works/pi-coding-agent';
import { expect, it, onTestFinished, vi } from 'vitest';
import {
  collect, execute, firstUserText, isSubagentContext, listing, project, receiptId, runAgent, runPrintMode, start, toolResults,
  type Responder,
} from './helpers/print-mode-runner.ts';

const task = (prompt: string) => ({ subagent_type: 'worker', prompt, description: prompt });
const launch = (prompt: string, notify = true) => fauxToolCall('agent_run', { ...task(prompt), notify });
const fail = () => fauxAssistantMessage([], { stopReason: 'error', errorMessage: 'invalid request' });

async function setup(respond: Responder, maxConcurrent = 4) {
  const workspace = project({ maxConcurrent }), eventBus = createEventBus();
  workspace.profile('worker', 'allowed_subagents: worker\nextensions: false');
  const { parentSession: parent } = await runPrintMode({ workspace, eventBus,
    respond: (ctx, options) => isSubagentContext(ctx) ? respond(ctx, options) : 'ready',
  });
  const rows = async () => listing(await execute(parent, 'processes')).filter(r => r.kind === 'agent');
  const charges = () => parent.sessionManager.getBranch().filter(e => e.type === 'usage');
  return { parent, rows, charges, eventBus };
}

it('does not resume from the failure record before supervision is ready', async () => {
  const finish = Promise.withResolvers<string>(), early = Promise.withResolvers<unknown>();
  onTestFinished(() => finish.resolve('cleanup'));
  let child = '';
  const { parent, rows } = await setup(ctx => {
    if (firstUserText(ctx) === 'child') return finish.promise;
    const [receipt] = toolResults(ctx);
    if (!receipt) return launch('child', false);
    if (!child) { child = receiptId(receipt); return fail(); }
    return toolResults(ctx, 'wait')[0] ?? fauxToolCall('wait', { completionOf: child });
  });
  const retry = (resume: string) => start(parent, { resume, description: 'retry', prompt: 'retry' });
  const off = parent.subscribe(e => {
    if (e.type !== 'entry_appended' || e.entry.type !== 'custom' || e.entry.customType !== 'subagents:record') return;
    const { id, status } = e.entry.data as { id: string; status: string };
    if (status !== 'error') return;
    off();
    queueMicrotask(() => early.resolve(retry(id)));
  });
  const lead = await start(parent, task('lead'));
  await expect(early.promise).rejects.toThrow('still running or cleaning up');
  expect(await collect(parent, lead.id)).toMatchObject({ invocation: 1, state: 'error', runningChildren: 1 });
  const supervised = { id: child, controlled: true, state: 'running' };
  expect(await collect(parent, child, 0)).toMatchObject(supervised);
  expect(await rows()).toContainEqual(expect.objectContaining(supervised));
  expect(await retry(lead.id)).toMatchObject({ invocation: 2 });
  await expect(collect(parent, child, 0)).rejects.toThrow('uncontrolled');
  finish.resolve('done');
  const resumed = await collect(parent, lead.id);
  expect(JSON.parse(resumed.result).results[0]).toMatchObject({ id: child, parentInvocation: 1, result: 'done' });
});

it('keeps a surviving child, its mail and late usage on the resumed branch', async () => {
  const send = Promise.withResolvers<void>(), sent = Promise.withResolvers<void>(), release = Promise.withResolvers<string>();
  let child = '';
  const { parent, rows, charges, eventBus } = await setup(async ctx => {
    if (firstUserText(ctx) === 'lead') {
      const [receipt] = toolResults(ctx);
      if (!receipt) return launch('child');
      child = receiptId(receipt);
      return fail();
    }
    await send.promise;
    if (!toolResults(ctx, 'send').length) return fauxToolCall('send', { to: parent.sessionId, input: 'branch mail' });
    sent.resolve();
    return release.promise;
  });
  onTestFinished(() => { send.resolve(); release.resolve('cleanup'); });
  // Hold automatic delivery so wait can check the same pending letter on both branches.
  await parent.extensionRunner.emit({ type: 'ui_prompt_start', reason: 'ui_prompt', kind: 'confirm' });
  const first = await runAgent(parent, task('lead'));
  expect(first).toMatchObject({ state: 'error', runningChildren: 1 });
  const tree = parent.sessionManager, before = tree.getLeafId()!;
  const retry = { resume: first.id, description: 'retry', prompt: 'retry' };
  // A refused checkpoint must not transfer either the inbox or control of the worker.
  await execute(parent, 'send', { to: first.id, input: 'for the next invocation' });
  const save = vi.spyOn(tree, 'appendCustomEntry').mockImplementationOnce(() => { throw Error('disk full'); });
  try { await expect(start(parent, retry)).rejects.toThrow('disk full'); }
  finally { save.mockRestore(); }
  expect(await collect(parent, first.id)).toMatchObject({ invocation: 1, pendingMessages: 1 });
  expect(await collect(parent, child, 0)).toMatchObject({ controlled: true, state: 'running' });
  const second = await runAgent(parent, retry);
  expect(second).toMatchObject({ state: 'error', invocation: 2, runningChildren: 1 });
  const after = tree.getLeafId()!;
  const ended = Promise.withResolvers<void>();
  eventBus.on('bitter-pi:agents:end', e => { if ((e as { id: string }).id === child) ended.resolve(); });
  send.resolve();
  await sent.promise;
  await parent.navigateTree(before);
  expect(await rows()).toMatchObject([{ id: first.id, invocation: 1, saved: true, usage: first.usage }]);
  await expect(collect(parent, child, 0)).rejects.toThrow('uncontrolled');
  const mail = () => execute(parent, 'wait', { messageFrom: child, timeout_ms: 0 });
  expect(await mail()).toEqual({ event: 'closed' });
  release.resolve('late result');
  await ended.promise;
  expect(charges()).toHaveLength(1);
  expect(tree.getLeafId()).toBe(before);
  await parent.navigateTree(after);
  expect(await mail()).toMatchObject({ event: 'ready', message: { from: child, input: 'branch mail' } });
  const late = await collect(parent, child);
  expect(late).toMatchObject({ result: 'late result', parentId: first.id, parentInvocation: 1 });
  expect(charges()).toMatchObject([{ usage: first.ownUsage }, {}, { usage: late.usage }]);
  expect(await collect(parent, first.id)).toMatchObject({ invocation: 2, pendingMessages: 1,
    usage: { totalTokens: second.usage.totalTokens + late.usage.totalTokens } });
});

it('settles the child and admits queued work if its failed parent’s final usage write throws', async () => {
  const release = Promise.withResolvers<string>(), holder = Promise.withResolvers<string>();
  const { parent, rows } = await setup(ctx => {
    switch (firstUserText(ctx)) {
      case 'lead': return toolResults(ctx).length ? fail() : launch('child');
      case 'child': return release.promise;
      case 'holder': return holder.promise;
      default: return 'admitted';
    }
  }, 2);
  onTestFinished(() => { release.resolve('cleanup'); holder.resolve('cleanup'); });
  const lead = await runAgent(parent, task('lead'));
  expect(lead).toMatchObject({ state: 'error', runningChildren: 1 });
  const child = (await rows()).find(r => r.parentId === lead.id);
  const busy = await start(parent, task('holder'));
  const queued = await start(parent, task('queued'));
  expect(queued).toMatchObject({ state: 'queued' });
  const tree = parent.sessionManager, append = tree.appendCustomEntry.bind(tree);
  const save = vi.spyOn(tree, 'appendCustomEntry').mockImplementation((type, data) => {
    if (type === 'subagents:record' && (data as { id: string }).id === lead.id) throw Error('disk full');
    return append(type, data);
  });
  const warning = vi.spyOn(console, 'error').mockImplementation(() => {});
  onTestFinished(() => { save.mockRestore(); warning.mockRestore(); });
  release.resolve('finished');
  expect(await collect(parent, child.id, 5000)).toMatchObject({ result: 'finished' });
  expect(await collect(parent, queued.id, 5000)).toMatchObject({ result: 'admitted' });
  expect(warning).toHaveBeenCalledWith(expect.any(String), expect.stringContaining('disk full'));
  holder.resolve('done');
  await collect(parent, busy.id);
});

it('passes control through failed generations, not past a live owner or over its finished children', async () => {
  const failMiddle = Promise.withResolvers<void>(), finish = Promise.withResolvers<string>();
  const launched = Promise.withResolvers<string>();
  let middle = '', old = '', oldTokens = 0;
  const { parent, rows, charges } = await setup(async ctx => {
    const [first, second] = toolResults(ctx);
    switch (firstUserText(ctx)) {
      case 'lead':
        if (!first) return launch('middle');
        middle = receiptId(first);
        return fail();
      case 'middle':
        if (!first) return launch('old', false);
        old = receiptId(first);
        if (!toolResults(ctx, 'wait').length) return fauxToolCall('wait', { completionOf: old });
        if (!second) return launch('leaf');
        oldTokens = JSON.parse(toolResults(ctx, 'wait')[0]).results[0].ownUsage.totalTokens;
        launched.resolve(receiptId(second));
        await failMiddle.promise;
        return fail();
      case 'old': return 'private';
      default: return finish.promise;
    }
  });
  onTestFinished(() => { failMiddle.resolve(); finish.resolve('cleanup'); });
  const lead = await runAgent(parent, task('lead'));
  const leaf = await launched.promise;
  await expect(collect(parent, leaf, 0)).rejects.toThrow('uncontrolled');
  failMiddle.resolve();
  expect(await collect(parent, middle)).toMatchObject({ state: 'error', runningChildren: 1, controlled: true });
  expect(await rows()).toMatchObject([
    { id: lead.id, pendingMessages: 1 }, { id: middle, controlled: true }, { id: leaf, controlled: true, state: 'running' },
  ]);
  await expect(collect(parent, old, 0)).rejects.toThrow('uncontrolled');
  await expect(execute(parent, 'history', { id: old })).rejects.toThrow('unavailable');
  await expect(execute(parent, 'history', { id: leaf })).rejects.toThrow(/supervis/i);
  finish.resolve('found');
  const last = await collect(parent, leaf);
  expect(last).toMatchObject({ state: 'completed', result: 'found', notice: 'pending' });
  await expect(start(parent, { resume: leaf, description: 'retry', prompt: 'retry' })).rejects.toThrow(/supervis/i);
  const owner = await collect(parent, middle), top = await collect(parent, lead.id);
  expect(owner).toMatchObject({ pendingMessages: 1, notice: 'pending', usage: {
    totalTokens: owner.ownUsage.totalTokens + oldTokens + last.usage.totalTokens,
  } });
  expect(charges()).toHaveLength(4);
  expect(charges().reduce((sum, e) => sum + e.usage.totalTokens, 0)).toBe(top.usage.totalTokens);
  expect(top).toMatchObject({ pendingMessages: 1, usage: { totalTokens: top.ownUsage.totalTokens + owner.usage.totalTokens } });
  expect(await execute(parent, 'wait', { timeout_ms: 0 })).toEqual({ event: 'timeout' });
});
