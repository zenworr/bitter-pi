import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fauxToolCall } from '@earendil-works/pi-ai';
import { createEventBus } from '@earendil-works/pi-coding-agent';
import { expect, it } from 'vitest';
import { agentCall, collect, isSubagentContext, project, receiptId, runPrintMode, toolResults } from './helpers/print-mode-runner.ts';

// A normal finite reply, not a provider that waits for cancellation to finish.
// A stuck agent_end delays shutdown long enough for the write to go through.
it.each(['close', 'interrupt', 'already aborted'])('releases the print-mode drain on %s', async mode => {
  const workspace = project(), eventBus = createEventBus();
  const path = join(workspace.cwd, 'marker');
  const started = Promise.withResolvers<void>(), draining = Promise.withResolvers<void>();
  let requests = 0, aborted = false;
  await runPrintMode({ workspace, eventBus,
    async respond(ctx, options) {
      if (!isSubagentContext(ctx)) return toolResults(ctx).length ? 'done' : agentCall({ prompt: 'write', description: 'write', notify: false });
      if (++requests > 1) return 'finished';
      options!.signal!.addEventListener('abort', () => { aborted = true; }, { once: true });
      started.resolve();
      await delay(250);
      return fauxToolCall('write', { path, content: 'ok' });
    },
    async duringTurn(parent, shutdown) {
      eventBus.on('bitter-pi:before-drain', () => {
        if (mode === 'already aborted') parent.agent.abort();
        draining.resolve();
      });
      await Promise.all([started.promise, draining.promise]);
      await parent.abort();
      if (mode === 'close') await shutdown();
      else {
        // Interrupting the current turn isn't closing the session.
        expect(requests).toBe(1);
        expect(await collect(parent, receiptId(toolResults(parent)[0]))).toMatchObject({ state: 'completed', result: 'finished' });
      }
    },
  });
  expect(requests).toBe(mode === 'close' ? 1 : 2);
  expect(aborted).toBe(mode === 'close');
  expect(existsSync(path)).toBe(mode !== 'close');
});
