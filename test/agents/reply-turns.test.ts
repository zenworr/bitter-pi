import { createEventBus, SessionManager, type ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { Agents } from '../../src/agents/agents.ts';
import { contentText, fauxToolCall } from '@earendil-works/pi-ai';
import { expect, it, vi } from 'vitest';
import * as runner from '../../src/agents/runner.ts';
import type { ChildOptions, Context } from '../../src/agents/types.ts';
import { project, runPrintMode } from './helpers/print-mode-runner.ts';

// Reuse a live SDK session through the runner's warm-resume path.
async function warm() {
  const requests: string[] = [];
  const { parentSession: session } = await runPrintMode({ respond(ctx) {
    requests.push(ctx.messages.flatMap(m => m.role === 'user' ? [contentText(m.content)] : []).at(-1)!);
    return requests.length === 2 ? fauxToolCall('processes', {}) : 'done';
  } });
  const controller = new AbortController();
  const options = { job: { session, controller, type: 'audit', profile: {}, lineage: {}, toolUses: 0, turns: 0 },
    resetHistory: async () => {} } as ChildOptions;
  const next = session.agent.prepareNextTurnWithContext = vi.fn(session.agent.prepareNextTurnWithContext!);
  const resume = (reply?: Parameters<typeof runner.run>[2]['reply']) => runner.run(options, 'inspect', { ready() {}, usage() {}, reply });
  return { session, controller, requests, next, resume };
}

it.each(['steer', 'stop', 'abort'])('holds SDK preparation after a tool reply until released: %s', async action => {
  const { session, controller, requests, next, resume } = await warm();
  const entered = Promise.withResolvers<void>(), gate = Promise.withResolvers<void>();
  const reply = vi.fn((stop: AbortSignal, signal?: AbortSignal) => { entered.resolve(); return gate.promise; });
  const done = resume(reply);
  try {
    await Promise.race([entered.promise, done]);
    expect(requests).toHaveLength(2);
    expect(next).not.toHaveBeenCalled();
    expect(reply).toHaveBeenCalledWith(controller.signal, session.agent.signal);
    if (action === 'steer') await session.steer('redirect');
    else if (action === 'stop') controller.abort();
    else session.agent.abort();
  } finally { gate.resolve(); await done; }
  expect(session.agent.prepareNextTurnWithContext).toBe(next);
  expect(next).toHaveBeenCalledTimes(action === 'steer' ? 1 : 0);
  expect(requests.slice(2)).toEqual(action === 'steer' ? ['redirect'] : []);
  if (action === 'steer') {
    await resume();
    expect(requests.slice(3)).toEqual(['inspect']);
    expect(reply).toHaveBeenCalledTimes(1);
  }
});

it('prepares an ordinary tool continuation without yielding when the gate has room', async () => {
  const { next, resume, requests } = await warm();
  const order: string[] = [];
  next.mockImplementationOnce(() => { order.push('prepare'); return undefined; });
  await resume(() => { queueMicrotask(() => order.push('microtask')); });
  expect(order).toEqual(['prepare', 'microtask']);
  expect(requests).toHaveLength(3);
});

it('leaves a missing SDK continuation callback alone', async () => {
  const { session, resume, requests } = await warm();
  session.agent.prepareNextTurnWithContext = undefined;
  const reply = vi.fn();
  await resume(reply);
  expect(requests).toHaveLength(3);
  expect(reply).not.toHaveBeenCalled();
  expect(session.agent.prepareNextTurnWithContext).toBeUndefined();
});

it('shares FIFO reply turns only among TUI children whose fleet can overflow one turn', async () => {
  const { cwd, profile } = project();
  profile('reader');
  const app = new Agents({ events: createEventBus(), appendEntry() {} } as unknown as ExtensionAPI);
  app.cwd = cwd;
  const root = { id: 'main', depth: 0, anchor: null };
  app.hub = { root, check: () => root, tools: () => [] } as unknown as Agents['hub'];
  const spy = vi.spyOn(runner, 'run').mockResolvedValue(undefined);
  async function start(mode: string, limit: number) {
    app.settings.maxConcurrent = limit;
    app.ctx = { cwd, mode, thinkingLevel: 'off', sessionManager: SessionManager.inMemory(cwd),
      isProjectTrusted: () => true } as unknown as Context;
    await app.spawn(app.ctx, { subagent_type: 'reader', description: 'read', prompt: 'read', notify: false }).done;
    return spy.mock.lastCall![2].reply;
  }
  try {
    expect(await start('print', 300)).toBeUndefined();
    expect(await start('tui', 128)).toBeUndefined();
    const turn = (await start('tui', 300))!;
    expect(await start('tui', 300)).toBe(turn);
    expect(await start('tui', 10)).toBeUndefined();
    const signal = new AbortController().signal, stop = new AbortController(), run = new AbortController();
    for (let i = 0; i < 128; i++) expect(turn(signal)).toBeUndefined();
    const seen: number[] = [];
    const wave = Array.from({ length: 129 }, (_, i) => turn(signal)!.then(() => seen.push(i)));
    const cancelled = [turn(stop.signal), turn(signal, run.signal)];
    stop.abort(); run.abort();
    await Promise.all(cancelled);
    expect(seen).toEqual([]);
    await wave[127];
    expect(seen).toEqual(Array.from({ length: 128 }, (_, i) => i));
    await turn(signal)!.then(() => seen.push(129));
    expect(seen.slice(-2)).toEqual([128, 129]);
  } finally { spy.mockRestore(); }
});
