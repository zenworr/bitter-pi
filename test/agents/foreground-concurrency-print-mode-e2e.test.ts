import { setTimeout as sleep } from 'node:timers/promises';
import { expect, it } from 'vitest';
import { agentCall, firstUserText, isSubagentContext, project, runPrintMode, toolResults } from './helpers/print-mode-runner.ts';

// Both calls must originate in ONE assistant turn so Pi itself controls parallel dispatch.
it.each([1, 0])('measures simultaneous child requests with maxConcurrentForeground: %i', async limit => {
  const order: string[] = [];
  let inFlight = 0;
  let peak = 0;
  const run = await runPrintMode({
    workspace: project({ maxConcurrentForeground: limit }),
    async respond(ctx) {
      if (!isSubagentContext(ctx)) {
        if (toolResults(ctx).length) return 'Both jobs are done.';
        return ['alpha', 'beta'].map(prompt => agentCall({ prompt, description: prompt, run_in_background: false }));
      }
      const label = firstUserText(ctx);
      order.push('start:' + label);
      peak = Math.max(peak, ++inFlight);
      await sleep(120);
      order.push('end:' + label);
      inFlight--;
      return label.toUpperCase() + '-RESULT';
    },
  });

  expect(order).toHaveLength(4);
  if (limit === 1) {
    expect(peak).toBe(1);
    expect(order[1]).toBe(order[0].replace('start:', 'end:'));
  } else {
    expect(peak).toBe(2);
    expect(order.slice(0, 2).every(event => event.startsWith('start:'))).toBe(true);
  }
  expect(run.results).toHaveLength(2);
  expect(run.results).toContainEqual(expect.stringContaining('ALPHA-RESULT'));
  expect(run.results).toContainEqual(expect.stringContaining('BETA-RESULT'));
  expect(run.responseText).toContain('Both jobs are done.');
});
