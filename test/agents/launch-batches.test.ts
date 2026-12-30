import { setImmediate } from 'node:timers/promises';
import { createEventBus, SessionManager, type ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { expect, it, vi } from 'vitest';
import { Agents } from '../../src/agents/agents.ts';
import type { Context } from '../../src/agents/types.ts';
import { project } from './helpers/print-mode-runner.ts';

let starts = 0;
vi.mock('../../src/agents/runner.ts', () => ({ run() { starts++; } }));

it.each([0, 50_000])('yields between TUI launch groups on a branch with %i saved entries', async size => {
  const { cwd, profile } = project();
  profile('reader');
  const parent = SessionManager.inMemory(cwd);
  const app = new Agents({ events: createEventBus(), appendEntry: parent.appendCustomEntry.bind(parent),
    getSettings: () => ({}), getActiveTools: () => [], getAllTools: () => [] } as unknown as ExtensionAPI);
  app.cwd = cwd;
  app.settings.maxConcurrent = 300;
  const ctx = { cwd, mode: 'tui', thinkingLevel: 'off', sessionManager: parent,
    isProjectTrusted: () => true } as unknown as Context;
  app.restore(ctx, Array(size).fill({ type: 'label' }));
  const root = { id: 'main', depth: 0, anchor: null };
  app.hub = { root, check: () => root, tools: () => [] } as unknown as Agents['hub'];
  const start = () => app.spawn(ctx, { subagent_type: 'reader', description: 'read', prompt: 'read', notify: false });
  await start().done; // Resolve the lazy runner import before counting turns.
  starts = 0;
  const jobs = Array.from({ length: app.settings.maxConcurrent }, start);
  await Promise.resolve(); // Queue input behind the first launch turn.
  await setImmediate();
  const beforeInput = starts;
  await setImmediate();
  const secondGroup = starts - beforeInput;
  await Promise.all(jobs.map(j => j.done));
  expect(starts).toBe(jobs.length);
  expect(beforeInput).toBeGreaterThan(1);
  expect(beforeInput).toBeLessThan(16);
  expect(secondGroup).toBeGreaterThan(beforeInput);
  // In a short session keep early input responsive. On a large branch each
  // extra paint can cost more than starting a dozen agents.
  if (size) expect(secondGroup).toBeGreaterThanOrEqual(12);
  else expect(secondGroup).toBeLessThanOrEqual(4);
  expect(beforeInput + secondGroup).toBeLessThan(jobs.length);

  // A later burst starts small again; input can cancel a pending start.
  starts = 0;
  const next = Array.from({ length: 16 }, start);
  await Promise.resolve();
  await setImmediate();
  expect(starts).toBe(beforeInput);
  const last = next.at(-1)!;
  expect(app.stop(last)).toBe(true);
  await Promise.all(next.map(j => j.done));
  expect(last.status).toBe('stopped');
  expect(starts).toBe(next.length - 1);
});
