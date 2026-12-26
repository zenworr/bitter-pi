import { contentText, fauxToolCall, getCurrentTools } from '@earendil-works/pi-ai';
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
  let description = '';
  let inFlight = 0,
    peak = 0;
  const run = await runPrintMode({
    workspace: project({ maxConcurrent: limit }),
    async respond(ctx) {
      if (!isSubagentContext(ctx)) {
        if (toolResults(ctx).length) return 'Both jobs are done.';
        description = getCurrentTools(ctx.messages).find(t => t.name === 'agent_run')!.description;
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
  expect(description).toContain(`${limit} shared subagent slot`);
  expect(description).toContain('Maximum depth 2 (main: 0); profiles can restrict delegation further.');
  expect(description).toContain('Your excess launches queue. Nested launches do not.');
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
      expect(rejection).toContain('0 of 2 shared slots free. Nested launches do not queue. No agent started.');
      expect(leaves).toEqual(['holding', 'retry']);
      expect(run.responseText).toContain('retry finished');
    } finally {
      release.resolve();
    }
  }
);

it('samples at child startup and warm resume without changing earlier messages or repeating after tools', async () => {
  const release = Promise.withResolvers<string>();
  const requests: string[][] = [], definitions: unknown[] = [];
  const { parentSession: parent } = await runPrintMode({
    workspace: project({ maxConcurrent: 2 }),
    respond(ctx) {
      if (!isSubagentContext(ctx)) return 'ready';
      if (firstUserText(ctx) === 'hold') return release.promise;
      requests.push(ctx.messages.flatMap(m => m.role === 'user' ? [contentText(m.content)] : []));
      definitions.push(getCurrentTools(ctx.messages));
      return toolResults(ctx, 'processes').at(-1) ?? fauxToolCall('processes', {});
    },
  });
  const lead = await start(parent, launch('lead').arguments);
  const holder = await start(parent, launch('hold').arguments);
  try {
    expect(lead).toMatchObject({ freeSlots: 1 });
    expect(await execute(parent, 'processes')).toMatchObject({ freeSlots: 0, depth: 0, slotLimit: 2, maxDepth: 2 });
    expect(JSON.parse((await collect(parent, lead.id)).result)).toMatchObject({ self: lead.id, depth: 1, freeSlots: 0 });
  } finally { release.resolve('done'); }
  await collect(parent, holder.id);
  expect(await execute(parent, 'processes')).toMatchObject({ freeSlots: 2 });
  await start(parent, { resume: lead.id, prompt: 'follow', description: 'follow' });
  await collect(parent, lead.id);
  const first = ['lead', expect.stringContaining('Depth 1 of 2. At invocation 1 start, 0 of 2 shared slots')];
  expect(requests).toEqual([first, first, [...first, 'follow', expect.stringContaining('At invocation 2 start, 1 of 2 shared slots')]]);
  for (const definitionsAtStart of definitions) expect(definitionsAtStart).toEqual(definitions[0]);
});

it.each([0, 1, 2])('reports effective depth without giving a denied child a start note (setting %i)', async maxSubagentDepth => {
  const workspace = project({ maxSubagentDepth });
  workspace.profile('worker', 'allowed_subagents: all' + (maxSubagentDepth === 2 ? '\ndisallowed_tools: agent_run' : ''));
  const children: string[] = [];
  const { parentSession: parent } = await runPrintMode({ workspace, respond(ctx) {
    if (isSubagentContext(ctx)) children.push(JSON.stringify(ctx.messages));
    return 'ready';
  } });
  if (maxSubagentDepth <= 1) expect(parent.getToolDefinition('agent_run')?.description).toContain('Only the main agent can delegate.');
  for (const isolated of [false, true]) {
    const receipt = await start(parent, { ...launch('worker').arguments, subagent_type: 'worker', isolated });
    expect(receipt).toMatchObject({ depth: 1, maxDepth: Math.max(1, maxSubagentDepth) });
    await collect(parent, receipt.id);
  }
  expect(children).toHaveLength(2);
  for (const request of children) expect(request).not.toContain('[Pi] Depth');
});
