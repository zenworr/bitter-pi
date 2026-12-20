import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { fauxToolCall } from '@earendil-works/pi-ai';
import { expect, it, vi } from 'vitest';
import { listing, agentCall, execute, isSubagentContext, runPrintMode } from './helpers/print-mode-runner.ts';

const blockingTool = fileURLToPath(new URL('./fixtures/blocking-tool-ext.mjs', import.meta.url));
const control = Symbol.for('pi-subagents:test:blocking-tool');
const marker = 'BACKGROUND_COMPLETION_VISIBLE';

it.each([1, 2])('delivers %i completion(s) together after the blocking tool batch, before the next request', async count => {
  const descriptions = count === 1 ? ['background child'] : ['first child', 'second child'];
  let jobs: { id: string; description: string }[] = [];
  const calls: string[][] = [];
  let children = 0;
  let atEntry: AbortSignal | undefined;
  let atExit: AbortSignal | undefined;
  let unblock!: () => void;
  const release = new Promise<void>(resolve => { unblock = resolve; });
  Reflect.set(globalThis, control, {
    release,
    entered(signal: AbortSignal) { atEntry = signal; },
    completed(signal: AbortSignal) { atExit = signal; },
  });
  try {
    await runPrintMode({
      extensionPaths: [blockingTool],
      respond(ctx) {
        if (isSubagentContext(ctx)) {
          children++;
          return marker;
        }
        calls.push(ctx.messages.flatMap(message => {
          if (message.role !== 'user') return [];
          const text = typeof message.content === 'string' ? message.content : message.content
            .map(block => block.type === 'text' ? block.text : '').join('');
          return text.includes(marker) ? [text] : [];
        }));
        if (calls.length > 1) return 'done';
        return [
          ...descriptions.map(description => agentCall({ description, prompt: description, notify: true })),
          fauxToolCall('blocking_tool', {}),
        ];
      },
      async duringTurn(parent) {
        // Listing must not consume the completions queued for delivery.
        await vi.waitFor(async () => {
          expect(atEntry).toBeDefined();
          jobs = listing(await execute(parent, 'processes')).filter(r => r.kind === 'agent') as typeof jobs;
          expect(jobs).toHaveLength(count);
          for (const description of descriptions) {
            expect(jobs).toContainEqual(expect.objectContaining({ description, state: 'completed' }));
          }
        }, { timeout: 10_000 });
        // Allow a premature, timer-driven delivery to become visible while the batch is blocked.
        if (count === 1) await sleep(350);
        expect(children).toBe(count);
        expect(calls).toHaveLength(1);
        expect(parent.isStreaming).toBe(true);
        expect(parent.messages.some(message =>
          message.role === 'custom' && JSON.stringify(message.content).includes(marker),
        )).toBe(false);
        expect(atEntry?.aborted).toBe(false);
        unblock();
      },
    });
    expect(atExit?.aborted).toBe(false);
    expect(children).toBe(count);
    expect(calls[1]).toHaveLength(1);
    const rows = calls[1][0].split('\n').map(line => JSON.parse(line));
    expect(rows).toHaveLength(count);
    expect(new Set(rows.map(r => r.from)).size).toBe(count);
    for (const { id } of jobs) expect(rows).toContainEqual(expect.objectContaining({
      from:id, invocation:1, completion:expect.objectContaining({result:marker,status:'completed'}),
    }));
  } finally {
    unblock();
    Reflect.deleteProperty(globalThis, control);
  }
});
