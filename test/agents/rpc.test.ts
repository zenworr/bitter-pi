import { setImmediate } from 'node:timers/promises';
import { createEventBus } from '@earendil-works/pi-coding-agent';
import { expect, it, vi } from 'vitest';
import {
  agentCall, firstUserText, isSubagentContext, project, receiptId, runPrintMode, toolResults,
} from './helpers/print-mode-runner.ts';

type Snapshot = { id: string; status: string; parentAgentId?: string; notificationPending?: true };
type Results = {
  ping: { version: number; features: string[] };
  spawn: { id: string };
  list: { agents: Snapshot[]; deliveryPending?: true };
  get: { agent: Snapshot };
  stop: { settled: boolean };
  consume: void;
  steer: void;
};

function client() {
  const eventBus = createEventBus();
  let sequence = 0;
  function rpc<K extends keyof Results>(method: K, params: Record<string, unknown> = {}) {
    const requestId = `test-${++sequence}`;
    const channel = `subagents:rpc:${method}`;
    const reply = Promise.withResolvers<Results[K]>();
    const off = eventBus.on(`${channel}:reply:${requestId}`, raw => {
      const response = raw as { success: true; data: Results[K] } | { success: false; error: string };
      if (response.success) reply.resolve(response.data);
      else reply.reject(new Error(response.error));
    });
    const timeout = setTimeout(() => reply.reject(new Error(`No reply to ${channel}`)), 3000);
    eventBus.emit(channel, { requestId, ...params });
    return reply.promise.finally(() => { clearTimeout(timeout); off(); });
  }
  const spawn = async (prompt: string, type = 'general-purpose') => (await rpc('spawn', {
    type, prompt, options: { description: prompt, isBackground: true },
  })).id;
  const get = async (agentId: string) => (await rpc('get', { agentId })).agent;
  return { eventBus, rpc, spawn, get };
}

it('returns a receipt by default and lets an RPC reader suppress the pending parent turn', async () => {
  const { eventBus, rpc, get } = client();
  const events: string[] = [];
  // An immediate launch can start before its tool returns the creation receipt.
  const created: unknown[] = [];
  eventBus.on('subagents:created', data => created.push(data));
  for (const name of ['ready', 'started', 'completed', 'disposed']) {
    eventBus.on(`subagents:${name}`, () => events.push(name));
  }
  const child = Promise.withResolvers<string>();
  const parent = Promise.withResolvers<string>();
  let receipt: string | undefined;
  const run = await runPrintMode({
    eventBus,
    respond(ctx) {
      if (isSubagentContext(ctx)) return child.promise;
      [receipt] = toolResults(ctx);
      return receipt ? parent.promise : agentCall({ prompt: 'inspect', description: 'audit' });
    },
    async duringTurn() {
      try {
        await vi.waitFor(() => expect(receipt).toContain('Agent ID:'), { timeout: 5000 });
        const agentId = receiptId(receipt!);
        expect(await rpc('ping')).toMatchObject({ version: 2, features: expect.arrayContaining(['consume', 'list', 'get']) });
        await expect(rpc('consume', { agentId })).rejects.toThrow('Agent not found or still running');
        child.resolve('AUDIT_RESULT');
        await vi.waitFor(() => expect(events).toContain('completed'), { timeout: 5000 });
        const done = {
          id: agentId, depth: 1, type: 'general-purpose', description: 'audit',
          status: 'completed', result: 'AUDIT_RESULT', notificationPending: true,
        };
        expect(await get(agentId)).toMatchObject(done);
        expect(await rpc('list')).toMatchObject({ agents: [done], deliveryPending: true });
        await rpc('consume', { agentId });
        expect((await get(agentId)).notificationPending).toBeUndefined();
        expect.soft((await rpc('list')).deliveryPending).toBeUndefined();
      } finally {
        child.resolve('cleanup');
        parent.resolve('done');
      }
    },
  });
  expect(run.modelCalls).toBe(3);
  expect(JSON.stringify(run.parentSession.messages)).not.toContain('AUDIT_RESULT');
  await run.dispose();
  expect(created).toMatchObject([{ id: receiptId(run.results[0]), isBackground: true }]);
  expect(events).toEqual(['ready', 'started', 'completed', 'disposed']);
});

it('cancels a queued RPC spawn without releasing the occupied slot or losing the next steer', async () => {
  const { eventBus, spawn, get, rpc } = client();
  const first = Promise.withResolvers<string>();
  const requests: string[] = [];
  const steers: unknown[] = [];
  eventBus.on('subagents:steered', data => steers.push(data));
  await runPrintMode({
    workspace: project({ maxConcurrent: 1 }), eventBus,
    respond(ctx) {
      if (!isSubagentContext(ctx)) return 'parent';
      const task = firstUserText(ctx);
      requests.push(task);
      if (task === 'first') return first.promise;
      return JSON.stringify(ctx.messages).includes('NEW_HINT') ? 'received' : 'missing';
    },
  });
  try {
    await spawn('first');
    const cancelled = await spawn('cancel');
    const next = await spawn('next');
    expect((await get(cancelled)).status).toBe('queued');
    expect(await rpc('stop', { agentId: cancelled })).toEqual({ settled: true });
    const stopped = await get(cancelled);
    expect(stopped.status).toBe('stopped');
    expect.soft(stopped.notificationPending).toBeUndefined();
    expect((await get(next)).status).toBe('queued');
    await rpc('steer', { agentId: next, message: 'NEW_HINT' });
    expect(steers).toMatchObject([{ id: next, message: 'NEW_HINT' }]);
    first.resolve('released');
    await vi.waitFor(async () => expect(await get(next)).toMatchObject({ status: 'completed', result: 'received' }), { timeout: 5000 });
    expect(requests[0]).toBe('first');
    expect(requests).not.toContain('cancel');
  } finally { first.resolve('cleanup'); }
});

it('exposes owned descendants read-only and waits for them on a repeated stop', async () => {
  const { eventBus, spawn, get, rpc } = client();
  const workspace = project();
  workspace.profile('owner', 'extensions: false\nallowed_subagents: worker');
  workspace.profile('worker', 'extensions: false');
  const release = Promise.withResolvers<string>();
  const failures: unknown[] = [];
  eventBus.on('subagents:failed', data => failures.push(data));
  let signal: AbortSignal | undefined;
  await runPrintMode({
    workspace, eventBus,
    respond(ctx, options) {
      if (!isSubagentContext(ctx)) return 'parent';
      if (firstUserText(ctx) === 'leaf') {
        signal = options?.signal;
        return release.promise; // Keep the request in flight even after abort.
      }
      return agentCall({ subagent_type: 'worker', prompt: 'leaf', description: 'nested', run_in_background: false });
    },
  });
  try {
    const agentId = await spawn('delegate', 'owner');
    await vi.waitFor(() => expect(signal?.aborted).toBe(false), { timeout: 5000 });
    const { agents } = await rpc('list');
    expect(agents).toHaveLength(2);
    const child = agents.find(a => a.parentAgentId === agentId);
    expect.assert(child, 'list must identify the child by its owner');
    expect(await get(child.id)).toMatchObject({ depth: 2, parentAgentId: agentId, status: 'running' });
    for (const method of ['stop', 'steer'] as const) {
      await expect(rpc(method, { agentId: child.id, message: 'redirect' })).rejects.toThrow('Agent is owned by another agent');
    }
    expect(await rpc('stop', { agentId, settleTimeoutMs: 20 })).toEqual({ settled: false });
    expect(signal?.aborted).toBe(true);
    expect.soft(await get(agentId)).toMatchObject({ status: 'stopped', settling: true });
    const retry = rpc('stop', { agentId }).catch(error => error);
    expect.soft(await Promise.race([retry, setImmediate()]), 'stop replied before the child unwound').toBeUndefined();
    release.resolve('late reply');
    expect.soft(await retry).toEqual({ settled: true });
    await vi.waitFor(async () => expect((await get(agentId)).status).toBe('stopped'));
    expect.soft(failures).toContainEqual(expect.objectContaining({ id: agentId, status: 'stopped' }));
    expect.soft(await get(agentId)).not.toHaveProperty('settling');
    await expect(rpc('consume', { agentId: child.id })).rejects.toThrow('Agent');
    await expect(rpc('stop', { agentId })).rejects.toThrow('Agent is not running');
  } finally { release.resolve('cleanup'); }
});

it('parks a completion off branch and delivers it once when returning to its dispatch leaf', async () => {
  const { eventBus, spawn, rpc } = client();
  const release = Promise.withResolvers<string>();
  const { parentSession: parent } = await runPrintMode({
    eventBus, respond: ctx => isSubagentContext(ctx) ? release.promise : 'parent',
  });
  const tree = parent.sessionManager;
  const root = tree.getBranch()[0].id;
  const notices = () => tree.getBranch().filter(e => e.type === 'custom_message' && e.customType === 'subagent-notification');
  try {
    const id = await spawn('branch task');
    const leaf = tree.getLeafId()!;
    await parent.navigateTree(root);
    release.resolve('ONLY_ON_ORIGINAL');
    await vi.waitFor(async () => expect((await rpc('list')).deliveryPending).toBe(true), { timeout: 5000 });
    const { agents } = await rpc('list');
    expect(agents).toMatchObject([{ id, status: 'completed' }]);
    expect.soft(agents[0].notificationPending).toBeUndefined();
    await parent.prompt('sibling turn');
    expect(JSON.stringify(tree.getBranch())).not.toContain('ONLY_ON_ORIGINAL');
    expect(tree.getEntries().filter(e => e.type === 'usage')).toEqual([]);
    await parent.navigateTree(leaf);
    await vi.waitFor(() => expect(notices()).toHaveLength(1), { timeout: 5000 });
    await parent.waitForIdle();
    expect(notices()).toMatchObject([{ content: expect.stringContaining('ONLY_ON_ORIGINAL') }]);
    expect(tree.getBranch().filter(e => e.type === 'usage')).toMatchObject([{ kind: 'subagent' }]);
    expect((await rpc('list')).deliveryPending).toBeUndefined();
  } finally { release.resolve('cleanup'); }
});
