import { createEventBus } from '@earendil-works/pi-coding-agent';
import { expect, it, vi } from 'vitest';
import { agentCall, start, collect, execute, toolResults, firstUserText, isSubagentContext, project, runPrintMode } from './helpers/print-mode-runner.ts';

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
    const a=await start(parent,task('first'));
    expect(status()).toStrictEqual({ busy:true });
    const b=await start(parent,task('cancel')), c=await start(parent,task('next'));
    expect(await collect(parent,c.id,0)).toMatchObject({state:'queued'});
    await execute(parent,'stop',{id:b.id});
    expect(await collect(parent,b.id)).toMatchObject({state:'stopped'});
    expect(await execute(parent,'send',{to:c.id,input:'NEW_HINT'})).toEqual({id:c.id});
    expect(status()).toStrictEqual({ busy: true });
    first.resolve('released');
    expect(await execute(parent,'wait',{completionOf:[a.id,c.id],timeout_ms:5000}))
      .toMatchObject({event:'ready',results:[{state:'completed',result:'released'},{state:'completed',result:'received'}]});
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
      return toolResults(ctx).length ? 'ready' : agentCall({ ...task('leaf', 'worker'), notify:false });
    },
  });
  try {
    const {id}=await start(parent, task('delegate','owner'));
    await vi.waitFor(() => expect(signal?.aborted).toBe(false), { timeout: 5000 });
    expect(await execute(parent, 'processes')).toMatchObject({count:3});
    await execute(parent,'stop',{id});
    await vi.waitFor(() => expect(signal?.aborted).toBe(true));
    expect(status()).toStrictEqual({ busy: true });
    release.resolve('late reply');
    expect(await collect(parent,id)).toMatchObject({state:'stopped'});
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
  const notices = () => tree.getBranch().filter(e => e.type === 'custom_message' && e.customType === 'bitter-pi:mail');
  try {
    await execute(parent,'agent_run',task('branch task'));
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
