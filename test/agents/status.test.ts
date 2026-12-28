import { fauxAssistantMessage } from '@earendil-works/pi-ai';
import { createEventBus } from '@earendil-works/pi-coding-agent';
import { expect, it, vi } from 'vitest';
import { agentCall, start, collect, execute, toolResults, firstUserText, isSubagentContext, project, runPrintMode } from './helpers/print-mode-runner.ts';

function probe(eventBus = createEventBus()) {
  function status() {
    let reply: unknown;
    eventBus.emit('bitter-pi:agents:status', (value: unknown) => { reply = value; });
    return reply;
  }
  const events: { phase: string; data: unknown; status: unknown }[] = [];
  for (const phase of ['start', 'end', 'idle']) eventBus.on(`bitter-pi:agents:${phase}`, data => {
    events.push({ phase, data, status: status() });
  });
  return { eventBus, status, events };
}
const task = (prompt: string, subagent_type = 'general-purpose') => ({ prompt, description: prompt, subagent_type });

it.each(['first', 'last'])('publishes idle after every end observer when the %s observer collects synchronously', async order => {
  const eventBus = createEventBus();
  let collected: ReturnType<typeof collect> | undefined;
  const listen = () => eventBus.on('bitter-pi:agents:end', data => {
    collected = collect(parent, (data as { id: string }).id);
  });
  if (order === 'first') listen();
  const { events, status } = probe(eventBus);
  if (order === 'last') listen();
  const { parentSession: parent } = await runPrintMode({ eventBus, respond: () => 'answer' });
  const idle = Promise.withResolvers<void>();
  eventBus.on('bitter-pi:agents:idle', () => idle.resolve());
  await execute(parent, 'agent_run', task('test'));
  await idle.promise;
  expect(await collected).toMatchObject({ result: 'answer' });
  expect(events.map(e => e.phase)).toEqual(['start', 'end', 'idle']);
  expect(events[1].status).toEqual({ running: false, busy: order === 'last' });
  expect(status()).toEqual({ running: false, busy: false });
});

it('pairs queued cancellation and completion with synchronous busy snapshots', async () => {
  const { eventBus, status, events } = probe();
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
    expect(status()).toStrictEqual({ busy: false, running: false });
    expect(Reflect.has(globalThis, Symbol.for('pi-subagents:manager'))).toBe(false);
    const a=await start(parent,task('first'));
    expect(status()).toStrictEqual({ busy: true, running: true });
    const b=await start(parent,task('cancel')), c=await start(parent,task('next'));
    expect(await collect(parent,c.id,0)).toMatchObject({state:'queued'});
    await execute(parent,'stop',{id:b.id});
    expect(await collect(parent,b.id)).toMatchObject({state:'stopped'});
    expect(await execute(parent,'send',{to:c.id,input:'NEW_HINT'})).toEqual({id:c.id,timestamp:expect.any(Number)});
    expect(status()).toStrictEqual({ busy: true, running: true });
    first.resolve('released');
    expect(await execute(parent,'wait',{completionOf:[a.id,c.id],timeout_ms:5000}))
      .toMatchObject({event:'ready',results:[{state:'completed',result:'released'},{state:'completed',result:'received'}]});
    const sessionId = parent.sessionManager.getSessionId();
    const run = (phase: string, receipt: typeof a, state: string, busy = true) => ({
      phase, data: { sessionId, id: receipt.id, invocation: receipt.invocation, parentId: sessionId, parentInvocation: undefined, state }, status: { busy, running: busy },
    });
    expect(events).toEqual([
      run('start', a, 'running'), run('start', b, 'queued'), run('start', c, 'queued'),
      run('end', b, 'stopped'), run('end', a, 'completed'), run('end', c, 'completed', false),
      { phase: 'idle', data: { sessionId }, status: { busy: false, running: false } },
    ]);
    expect(requests[0]).toBe('first');
    expect(requests).not.toContain('cancel');
    expect(status()).toStrictEqual({ busy: false, running: false });
    await dispose();
    expect(status()).toBeUndefined();
  } finally { first.resolve('cleanup'); }
});

it('remains busy during cancellation until owned descendants have unwound', async () => {
  const { eventBus, status, events } = probe();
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
    expect(status()).toStrictEqual({ busy: true, running: true });
    release.resolve('late reply');
    expect(await collect(parent,id)).toMatchObject({state:'stopped'});
    await vi.waitFor(() => expect(status()).toStrictEqual({ busy: false, running: false }));
    const sessionId = parent.sessionManager.getSessionId();
    expect(events).toHaveLength(5);
    expect(events[0]).toMatchObject({ phase: 'start', data: { sessionId, id, parentId: sessionId } });
    expect(events[1]).toMatchObject({ phase: 'start', data: { sessionId, parentId: id, parentInvocation: 1 } });
    for (const {data} of events.slice(0, 2)) {
      expect(events.slice(2, 4)).toContainEqual(expect.objectContaining({ phase: 'end', data: { ...data as object, state: 'stopped' } }));
    }
    expect(events[4].phase).toBe('idle');
  } finally { release.resolve('cleanup'); }
});

it('protects a parked completion until it is delivered exactly once on its original branch', async () => {
  const { eventBus, status, events } = probe();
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
    expect(status()).toStrictEqual({ busy: true, running: false });
    expect(events.map(e => e.phase)).toEqual(['start', 'end', 'idle']);
    for (const e of events.slice(1)) expect(e.status).toEqual({ busy: true, running: false });
    expect(JSON.stringify(tree.getBranch())).not.toContain('ONLY_ON_ORIGINAL');
    expect(tree.getEntries().filter(e => e.type === 'usage')).toEqual([]);
    await parent.navigateTree(leaf);
    await vi.waitFor(() => expect(notices()).toHaveLength(1), { timeout: 5000 });
    await parent.waitForIdle();
    expect(events.map(e => e.phase)).toEqual(['start', 'end', 'idle', 'idle']);
    expect(events.at(-1)?.status).toEqual({ busy: false, running: false });
    expect(notices()).toMatchObject([{ content: expect.stringContaining('ONLY_ON_ORIGINAL') }]);
    expect(tree.getBranch().filter(e => e.type === 'usage')).toMatchObject([{ kind: 'subagent' }]);
    expect(status()).toStrictEqual({ busy: false, running: false });
  } finally { release.resolve('cleanup'); }
});

it('pairs isolated runs, failures and reload cancellation without replay or duplicate listeners', async () => {
  const { eventBus, events } = probe();
  const { parentSession: parent } = await runPrintMode({ eventBus, respond(ctx) {
    if (!isSubagentContext(ctx)) return 'parent';
    return firstUserText(ctx) === 'fail' ? fauxAssistantMessage([], { stopReason: 'error', errorMessage: 'private' }) : 'answer';
  } });
  await expect(start(parent, task('invalid', 'missing'))).rejects.toThrow();
  expect(events).toEqual([]);
  const failed = await start(parent, { ...task('fail'), isolated: true });
  expect(await collect(parent, failed.id)).toMatchObject({ state: 'error' });
  const closing = await start(parent, task('reload'));
  await parent.reload();
  const fresh = await start(parent, task('fresh'));
  await collect(parent, fresh.id);
  const next = await start(parent, { resume: fresh.id, prompt: 'again', description: 'again', notify: true });
  await collect(parent, fresh.id);
  expect(next).toEqual({ ...fresh, invocation: 2 });
  const phases = ({ id, invocation }: typeof next, state: string) => [
    { phase: 'start', data: { id, invocation, state: 'running' } }, { phase: 'end', data: { id, invocation, state } },
  ];
  const idle = { phase: 'idle', status: { busy: false, running: false } };
  expect(events).toMatchObject([
    ...phases(failed, 'error'), idle, ...phases(closing, 'stopped'),
    ...phases(fresh, 'completed'), idle, ...phases(next, 'completed'), idle,
  ]);
});

it('answers a named status request only from that session on a shared bus', async () => {
  const { eventBus, status } = probe();
  const release = Promise.withResolvers<string>();
  const open = () => runPrintMode({ eventBus, respond: ctx => isSubagentContext(ctx) ? release.promise : 'parent' });
  const { parentSession: busy } = await open(), { parentSession: quiet } = await open();
  function ask(request: object) {
    const replies: unknown[] = [];
    eventBus.emit('bitter-pi:agents:status', { ...request, respond: (value: unknown) => { replies.push(value); } });
    return replies;
  }
  try {
    const { id } = await start(busy, task('work'));
    const [a, b] = [busy, quiet].map(s => s.sessionManager.getSessionId());
    expect(ask({ sessionId: a })).toStrictEqual([{ sessionId: a, running: true, busy: true }]);
    expect(ask({ sessionId: b })).toStrictEqual([{ sessionId: b, running: false, busy: false }]);
    expect(ask({ sessionId: 'other' })).toEqual([]);
    expect(ask({})).toEqual([]);
    for (const invalid of [undefined, null, 'text', { sessionId: a }, { sessionId: a, respond: true }])
      eventBus.emit('bitter-pi:agents:status', invalid);
    // Existing callers pass a bare callback and expect exactly two fields.
    expect(Object.keys(status() as object).sort()).toEqual(['busy', 'running']);
    await quiet.reload();
    expect(ask({ sessionId: b })).toHaveLength(1);
    release.resolve('done');
    await collect(busy, id);
    expect(ask({ sessionId: a })).toStrictEqual([{ sessionId: a, running: false, busy: false }]);
  } finally { release.resolve('cleanup'); }
});
