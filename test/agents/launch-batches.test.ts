import { setImmediate } from 'node:timers/promises';
import { createEventBus, SessionManager, type ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { expect, it, vi } from 'vitest';
import { Agents } from '../../src/agents/agents.ts';
import type { Context } from '../../src/agents/types.ts';
import { project } from './helpers/print-mode-runner.ts';

let starts = 0;
vi.mock('../../src/agents/runner.ts', () => ({ run() { starts++; } }));

it('starts TUI agents in groups and lets input through between groups even with free slots', async () => {
  const { cwd, profile } = project();
  profile('reader');
  const app = new Agents({ events: createEventBus(), appendEntry() {} } as unknown as ExtensionAPI);
  app.cwd = cwd;
  app.settings.maxConcurrent = 300;
  const ctx = { cwd, mode: 'tui', thinkingLevel: 'off', sessionManager: SessionManager.inMemory(cwd),
    isProjectTrusted: () => true } as unknown as Context;
  app.ctx = ctx;
  const root = { id: 'main', depth: 0, anchor: null };
  app.hub = { root, check: () => root, tools: () => [] } as unknown as Agents['hub'];
  const start = () => app.spawn(ctx, { subagent_type: 'reader', description: 'read', prompt: 'read', notify: false });
  await start().done; // Resolve the lazy runner import before counting turns.
  starts = 0;
  const jobs = Array.from({ length: app.settings.maxConcurrent }, start);
  await Promise.resolve(); // Queue input behind the first launch turn.
  await setImmediate();
  const beforeInput = starts;
  await Promise.all(jobs.map(j => j.done));
  expect(starts).toBe(jobs.length);
  expect(beforeInput).toBeGreaterThan(1);
  expect(beforeInput).toBeLessThan(jobs.length);
});
