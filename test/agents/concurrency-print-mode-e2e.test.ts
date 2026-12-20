import { expect, it, vi } from 'vitest';
import {
  agentCall,
  collect,
  start,
  execute,
  firstUserText,
  isSubagentContext,
  poll,
  project,
  runPrintMode,
  toolResults,
  listing,
} from './helpers/print-mode-runner.ts';

const launch = (prompt: string, notify = false) => agentCall({ prompt, description: prompt, notify });

// Both calls originate in ONE assistant turn so Pi itself controls parallel dispatch.
it.each([1, 2])('shares maxConcurrent: %i across parallel launches', async limit => {
  const release = Promise.withResolvers<void>();
  const order: string[] = [];
  let inFlight = 0,
    peak = 0;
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
        await vi.waitFor(
          async () => {
            expect(inFlight).toBe(limit);
            expect(
              listing(await execute(parent, 'processes'))
                .filter(r => r.kind === 'agent')
                .sort((a, b) => a.description.localeCompare(b.description))
            ).toMatchObject([{ state: 'running' }, { state: limit === 1 ? 'queued' : 'running' }]);
          },
          { timeout: 5000 }
        );
      } finally {
        release.resolve();
      }
    },
  });
  expect(order).toHaveLength(4);
  expect(peak).toBe(limit);
  if (limit === 1) expect(order[1]).toBe(order[0].replace('start:', 'end:'));
  else expect(order.slice(0, 2).every(event => event.startsWith('start:'))).toBe(true);
  expect(run.results).toHaveLength(2);
  for (const [i, task] of ['ALPHA', 'BETA'].entries())
    expect(await collect(run.parentSession, JSON.parse(run.results[i]).id)).toMatchObject({ result: task + '-RESULT' });
  expect(run.responseText).toBe('Both jobs are done.');
});

it.each([true, false])('stopping a running job frees its slot for the other mode (notify first: %s)', async notify => {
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
  const first = await start(parentSession, { ...launch('first', notify).arguments, name: 'first' });
  await entered.promise;
  const second = await start(parentSession, { ...launch('second', !notify).arguments, name: 'second' });
  expect(
    listing(await execute(parentSession, 'processes'))
      .filter(r => r.kind === 'agent')
      .sort((a, b) => a.name.localeCompare(b.name))
  ).toMatchObject([
    { name: 'first', state: 'running' },
    { name: 'second', state: 'queued' },
  ]);
  expect(requests).toEqual(['first']);
  await execute(parentSession, 'stop', { id: first.id });
  expect(await collect(parentSession, first.id)).toMatchObject({ state: 'stopped' });
  expect(await collect(parentSession, second.id)).toMatchObject({ state: 'completed', result: 'promoted' });
  expect(requests).toEqual(['first', 'second']);
});

it.each([false, true])(
  'rejects a full nested launch without waiting and reuses the released slot (notify: %s)',
  async notify => {
    const release = Promise.withResolvers<void>();
    const leaves: string[] = [];
    let rejection = '';
    try {
      const run = await runPrintMode({
        workspace: project({ maxConcurrent: 2 }),
        async respond(ctx) {
          const task = firstUserText(ctx);
          const results = toolResults(ctx);
          if (!isSubagentContext(ctx))
            return !results.length ? launch('owner') : (toolResults(ctx, 'wait')[0] ?? poll(results[0]));
          if (task !== 'owner') {
            leaves.push(task);
            if (task === 'holding') await release.promise;
            return task + ' finished';
          }
          if (!results.length) return launch('holding', true);
          // Both slots belong to this owner and its child. Neither can finish until this call returns.
          if (results.length === 1) return launch('overflow', notify);
          rejection = results[1];
          release.resolve();
          const waits = toolResults(ctx, 'wait');
          if (!waits.length) return poll(results[0]);
          if (!results[2]) return launch('retry');
          return waits[1] ?? poll(results[2]);
        },
        timeoutMs: 5000,
      });
      expect(rejection).toMatch(/concurrent.*limit.*2/i);
      expect(leaves).toEqual(['holding', 'retry']);
      expect(run.responseText).toContain('retry finished');
    } finally {
      release.resolve();
    }
  }
);
