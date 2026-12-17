import { createEventBus } from '@earendil-works/pi-coding-agent';
import { expect, it, vi } from 'vitest';
import { agentCall, execute, firstUserText, isSubagentContext, project, runPrintMode } from './helpers/print-mode-runner.ts';

function probe() {
  const eventBus = createEventBus();
  function status() {
    let reply: unknown;
    eventBus.emit('bitter-pi:agents:status', (value: unknown) => { reply = value; });
    return reply;
  }
  return { eventBus, status };
}
const task = (prompt: string, subagent_type = 'general-purpose') => ({ prompt, description: prompt, subagent_type });

it('exposes just a synchronous busy bit; queued cancellation and steering share the tool path', async () => {
  const { eventBus, status } = probe();
  const first = Promise.withResolvers<string>();
  const requests: string[] = [];
  const { parentSession: parent, dispose } = await runPrintMode({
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
    expect(status()).toStrictEqual({ busy: false });
    expect(Reflect.has(globalThis, Symbol.for('pi-subagents:manager'))).toBe(false);
    expect(await execute(parent, 'agent', task('first'))).toMatchObject({ status: 'running' });
    expect(status()).toStrictEqual({ busy: true });
    for (const prompt of ['cancel', 'next']) expect(await execute(parent, 'agent', { ...task(prompt), name: prompt }))
      .toMatchObject({ status: 'queued' });
    expect(await execute(parent, 'agent_stop', { agent_id: 'cancel' })).toMatchObject({ status: 'stopped' });
    expect(await execute(parent, 'agent_steer', { agent_id: 'next', message: 'NEW_HINT' })).toMatchObject({ status: 'queued' });
    expect(status()).toStrictEqual({ busy: true });
    first.resolve('released');
    expect(await execute(parent, 'agent_result', { agent_id: ['general-purpose', 'next'], wait: true, timeout_ms: 5000 }))
      .toMatchObject([{ status: 'completed', result: 'released' }, { status: 'completed', result: 'received' }]);
    expect(requests[0]).toBe('first');
    expect(requests).not.toContain('cancel');
    expect(status()).toStrictEqual({ busy: false });
    await dispose();
    expect(status()).toBeUndefined();
  } finally { first.resolve('cleanup'); }
});

it('remains busy during cancellation until owned descendants have unwound', async () => {
  const { eventBus, status } = probe();
  const workspace = project();
  workspace.profile('owner', 'extensions: false\nallowed_subagents: worker');
  workspace.profile('worker', 'extensions: false');
  const release = Promise.withResolvers<string>();
  let signal: AbortSignal | undefined;
  const { parentSession: parent } = await runPrintMode({
    workspace, eventBus,
    respond(ctx, options) {
      if (!isSubagentContext(ctx)) return 'parent';
      if (firstUserText(ctx) === 'leaf') { signal = options?.signal; return release.promise; }
      return agentCall({ ...task('leaf', 'worker'), run_in_background: false });
    },
  });
  try {
    await execute(parent, 'agent', task('delegate', 'owner'));
    await vi.waitFor(() => expect(signal?.aborted).toBe(false), { timeout: 5000 });
    expect(await execute(parent, 'agent_result')).toMatchObject({ count: 1 });
    const stopped = execute(parent, 'agent_stop', { agent_id: 'owner' });
    await vi.waitFor(() => expect(signal?.aborted).toBe(true));
    expect(status()).toStrictEqual({ busy: true });
    release.resolve('late reply');
    expect(await stopped).toMatchObject({ status: 'stopped' });
    await vi.waitFor(() => expect(status()).toStrictEqual({ busy: false }));
  } finally { release.resolve('cleanup'); }
});

it('protects a parked completion until it is delivered exactly once on its original branch', async () => {
  const { eventBus, status } = probe();
  const release = Promise.withResolvers<string>(), started = Promise.withResolvers<void>();
  const { parentSession: parent } = await runPrintMode({
    eventBus, respond(ctx) {
      if (!isSubagentContext(ctx)) return 'parent';
      started.resolve();
      return release.promise;
    },
  });
  const tree = parent.sessionManager;
  const root = tree.getBranch()[0].id;
  const notices = () => tree.getBranch().filter(e => e.type === 'custom_message' && e.customType === 'subagent-notification');
  try {
    await execute(parent, 'agent', task('branch task'));
    await started.promise;
    const leaf = tree.getLeafId()!;
    await parent.navigateTree(root);
    release.resolve('ONLY_ON_ORIGINAL');
    await parent.prompt('sibling turn'); // Print-mode drain waits for completion, not delivery on another branch.
    expect(status()).toStrictEqual({ busy: true });
    expect(JSON.stringify(tree.getBranch())).not.toContain('ONLY_ON_ORIGINAL');
    expect(tree.getEntries().filter(e => e.type === 'usage')).toEqual([]);
    await parent.navigateTree(leaf);
    await vi.waitFor(() => expect(notices()).toHaveLength(1), { timeout: 5000 });
    await parent.waitForIdle();
    expect(notices()).toMatchObject([{ content: expect.stringContaining('ONLY_ON_ORIGINAL') }]);
    expect(tree.getBranch().filter(e => e.type === 'usage')).toMatchObject([{ kind: 'subagent' }]);
    expect(status()).toStrictEqual({ busy: false });
  } finally { release.resolve('cleanup'); }
});
