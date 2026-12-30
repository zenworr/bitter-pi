import { contentText, fauxToolCall } from '@earendil-works/pi-ai';
import { expect, it, onTestFinished } from 'vitest';
import { run, shutdown } from '../../src/agents/runner.ts';
import { settings } from '../../src/agents/profiles.ts';
import type { ChildOptions, Job } from '../../src/agents/types.ts';
import { delivery } from '../../src/shared/delivery.ts';
import { Inbox } from '../../src/shared/mail.ts';
import { isSubagentContext, runPrintMode } from './helpers/print-mode-runner.ts';

it('delivers mail posted during a child reply gate exactly once before completion', async () => {
  const deliveries: number[] = [];
  const { parentSession } = await runPrintMode({ respond(ctx) {
    if (!isSubagentContext(ctx)) return 'parent';
    const mail = ctx.messages.flatMap(m => m.role === 'user' ? contentText(m.content).match(/LATE_HINT/g) ?? [] : []);
    deliveries.push(mail.length);
    if (deliveries.length === 1) return fauxToolCall('read', { path: '.pi/subagents.json' });
    return mail.length ? 'received' : 'without mail';
  } });
  const ctx = parentSession.extensionRunner.createToolContext('test', undefined);
  const box = new Inbox();
  const job = {
    id: 'child', type: 'audit', model: parentSession.model, controller: new AbortController(),
    profile: { name: 'audit', prompt: '', tools: ['read'], extensions: false, skills: false },
    builtins: ['read'], excludeTools: [], activeTools: ['read'],
    lineage: { box }, delegates: new Set<Job>(), toolUses: 0, turns: 0,
  } as Job;
  onTestFinished(() => shutdown(job.session));
  const options: ChildOptions = { ctx, cwd: ctx.cwd, settings: settings(ctx.cwd, false), job, customTools: [], resetHistory: async () => {},
    install(pi) { job.delivery = delivery(pi, () => box); },
  };
  const entered = Promise.withResolvers<void>(), gate = Promise.withResolvers<void>();
  const done = run(options, 'inspect', { ready() {}, usage() {}, reply() {
    entered.resolve();
    return gate.promise;
  } });
  try {
    await Promise.race([entered.promise, done]);
    expect(deliveries).toEqual([0]);
    box.post({ id: 'parent', depth: 0, anchor: null }, { input: 'LATE_HINT' });
    expect(box.queued.size).toBe(1);
  } finally { gate.resolve(); await done; }
  expect(job.error).toBeUndefined();
  expect(job.result).toBe('received');
  // The tool-result inbox check precedes the gate. Late mail may cost one more
  // request, but must arrive exactly once before the child settles.
  expect([[0, 1], [0, 0, 1]]).toContainEqual(deliveries);
});
