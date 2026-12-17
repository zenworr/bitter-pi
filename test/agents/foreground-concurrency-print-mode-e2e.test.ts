import { expect, it, vi } from 'vitest';
import {
  agentCall, execute, firstUserText, isSubagentContext, poll, project, runPrintMode, toolResults,
  listing,
} from './helpers/print-mode-runner.ts';

const launch = (prompt: string, background = false) => agentCall({ prompt, description: prompt, run_in_background: background });

// Both calls originate in ONE assistant turn so Pi itself controls parallel dispatch.
it.each([1, 2])('shares maxConcurrent: %i across parallel foreground calls', async limit => {
  const release = Promise.withResolvers<void>();
  const order: string[] = [];
  let inFlight = 0, peak = 0;
  const run = await runPrintMode({
    workspace: project({ maxConcurrent: limit }),
    async respond(ctx) {
      if (!isSubagentContext(ctx)) {
        if (toolResults(ctx).length) return 'Both jobs are done.';
        return [launch('alpha'), launch('beta')];
      }
      const label = firstUserText(ctx);
      order.push('start:' + label);
      peak = Math.max(peak, ++inFlight);
      await release.promise;
      order.push('end:' + label);
      inFlight--;
      return label.toUpperCase() + '-RESULT';
    },
    async duringTurn(parent) {
      try {
        await vi.waitFor(async () => {
          expect(inFlight).toBe(limit);
          expect(listing(await execute(parent, 'agent_result')).sort((a, b) => a.description.localeCompare(b.description))).toMatchObject([
            { status: 'running' }, { status: limit === 1 ? 'queued' : 'running' },
          ]);
        }, { timeout: 5000 });
      } finally { release.resolve(); }
    },
  });
  expect(order).toHaveLength(4);
  expect(peak).toBe(limit);
  if (limit === 1) expect(order[1]).toBe(order[0].replace('start:', 'end:'));
  else expect(order.slice(0, 2).every(event => event.startsWith('start:'))).toBe(true);
  expect(run.results).toHaveLength(2);
  expect(run.results).toContainEqual(expect.stringContaining('ALPHA-RESULT'));
  expect(run.results).toContainEqual(expect.stringContaining('BETA-RESULT'));
  expect(run.responseText).toBe('Both jobs are done.');
});

it.each([true, false])('stopping a running job frees its slot for the other mode (background first: %s)', async background => {
  const entered = Promise.withResolvers<void>();
  const requests: string[] = [];
  const { parentSession } = await runPrintMode({
    workspace: project({ maxConcurrent: 1 }),
    async respond(ctx, options) {
      if (!isSubagentContext(ctx)) return 'ready';
      const task = firstUserText(ctx);
      requests.push(task);
      if (task === 'second') return 'promoted';
      entered.resolve();
      await new Promise(resolve => options!.signal!.addEventListener('abort', resolve, { once: true }));
      return 'discarded';
    },
  });
  const start = (name: string, bg: boolean) => execute(parentSession, 'agent', { ...launch(name, bg).arguments, name });
  const first = start('first', background);
  await entered.promise;
  const second = start('second', !background);
  expect(listing(await execute(parentSession, 'agent_result')).sort((a, b) => a.handle.localeCompare(b.handle))).toMatchObject([
    { handle: 'first', status: 'running' }, { handle: 'second', status: 'queued' },
  ]);
  expect(requests).toEqual(['first']);
  expect(await execute(parentSession, 'agent_stop', { agent_id: 'first' })).toMatchObject({ status: 'stopped' });
  expect(await first).toMatchObject({ status: background ? 'running' : 'stopped' });
  expect(await second).toMatchObject({ status: background ? 'completed' : 'queued' });
  expect(await execute(parentSession, 'agent_result', { agent_id: 'second', wait: true })).toMatchObject({
    status: 'completed', result: 'promoted',
  });
  expect(requests).toEqual(['first', 'second']);
});

it.each([false, true])('rejects a full nested launch without waiting and reuses the released slot (background: %s)', async background => {
  const release = Promise.withResolvers<void>();
  const leaves: string[] = [];
  let rejection = '';
  try {
    const run = await runPrintMode({
      workspace: project({ maxConcurrent: 2 }),
      async respond(ctx) {
        const task = firstUserText(ctx);
        const results = toolResults(ctx);
        if (!isSubagentContext(ctx)) return results[0] ?? launch('owner');
        if (task !== 'owner') {
          leaves.push(task);
          if (task === 'holding') await release.promise;
          return task + ' finished';
        }
        if (!results.length) return launch('holding', true);
        // Both slots belong to this owner and its child. Neither can finish until this call returns.
        if (results.length === 1) return launch('overflow', background);
        rejection = results[1];
        release.resolve();
        if (!toolResults(ctx, 'agent_result').length) return poll(results[0], true);
        return results[2] ?? launch('retry');
      },
      timeoutMs: 5000,
    });
    expect(rejection).toMatch(/concurrent.*limit.*2/i);
    expect(leaves).toEqual(['holding', 'retry']);
    expect(run.responseText).toContain('retry finished');
  } finally { release.resolve(); }
});
