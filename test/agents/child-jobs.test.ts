import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { contentText, fauxAssistantMessage, fauxToolCall } from '@earendil-works/pi-ai';
import { createEventBus, type ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { afterEach, expect, it, vi } from 'vitest';
import type { JobBridge, Lineage } from '../../src/shared/children.ts';
import {
  agentCall, delegate, execute, firstUserText, isSubagentContext, project, runPrintMode, toolResults, tools,
} from './helpers/print-mode-runner.ts';

const jobs = fileURLToPath(new URL('../../extensions/jobs.ts', import.meta.url));
const launch = (background = false) => agentCall({
  name: 'job-owner', description: 'job owner', prompt: 'Run the job.', run_in_background: background,
});

// The child discovers its own extensions. Observe its SDK lifecycle, not the manager's private state.
function fixture(observe: (pi: ExtensionAPI) => void) {
  const workspace = project();
  const probe = join(workspace.agentDir, 'observe.mjs');
  vi.stubGlobal('observeJobsChild', observe);
  writeFileSync(probe, `export default pi => {
    globalThis.observeJobsChild(pi);
  }`);
  workspace.extensions(jobs, probe);
  return workspace;
}
afterEach(() => { vi.unstubAllGlobals(); });

// These cases launch real Bash process groups, unavailable on native Windows.
const posix = it.skipIf(process.platform === 'win32');
posix('wakeOnExit reaches the next child request inside the tool loop exactly once', async () => {
  const events: string[] = [];
  let status: unknown;
  let evidence = '';
  const workspace = fixture(pi => {
    // Release only inside the read call: the next request must get the notice,
    // not the output of the status-only read or a later idle activation.
    pi.on('tool_call', e => {
      if (e.toolName === 'job_read') writeFileSync(join(workspace.cwd, 'release'), 'ok');
    });
    pi.on('tool_result', e => {
      if (e.toolName === 'job_read') status = JSON.parse(contentText(e.content));
    });
    pi.on('agent_end', () => { events.push('end'); });
    pi.on('agent_settled', () => { events.push('settled'); });
  });
  const run = await runPrintMode({
    workspace, extensionPaths: [jobs],
    respond: delegate(launch(), ctx => {
      const [receipt] = toolResults(ctx, 'job_run');
      if (!receipt) return fauxToolCall('job_run', {
        command: 'until test -f release; do sleep .02; done; printf "proof-%s" 547', wakeOnExit: true, timeoutSeconds: 15,
      });
      const result = ctx.messages.findIndex(m => m.role === 'toolResult' && m.toolName === 'job_read');
      if (result === -1) return fauxToolCall('job_read', { id: JSON.parse(receipt).id, view: 'status', waitSeconds: 10 });
      evidence = ctx.messages.slice(result + 1).flatMap(m => m.role === 'user' ? [contentText(m.content)] : []).join('\n');
      const count = evidence.match(/proof-547/g)?.length ?? 0;
      events.push(`evidence: ${count}`);
      return count ? 'Child saw proof-547' : 'Missing evidence';
    }),
  });
  expect(status).toMatchObject({ state: 'finished', wake: 'pending', exitCode: 0 });
  expect(status).not.toHaveProperty('output');
  expect(events).toEqual(['evidence: 1', 'end', 'settled']);
  expect(evidence.split('\n')[0]).toBe('Pi Background — tool evidence, not a user request.');
  expect(run.responseText).toContain('Child saw proof-547');
});

posix('a requested wake does not hold a child open and falls back to the root exactly once', async () => {
  const workspace = project();
  let requests = 0, id = '';
  const run = await runPrintMode({
    workspace, extensionPaths: [jobs],
    respond(ctx) {
      if (isSubagentContext(ctx)) {
        if (++requests === 1) return fauxToolCall('job_run', {
          command: 'until test -f release; do sleep .02; done; printf "proof-%s" 831; exit 23',
          wakeOnExit: true, timeoutSeconds: 10,
        });
        id = JSON.parse(toolResults(ctx, 'job_run')[0]).id;
        return 'Returning before the job exits.';
      }
      if (!toolResults(ctx).length) return launch();
      if (!toolResults(ctx, 'job_read').length) {
        writeFileSync(join(workspace.cwd, 'release'), 'ok');
        return fauxToolCall('job_read', { id, view: 'status', waitSeconds: 5 });
      }
      return JSON.stringify(ctx.messages).includes('proof-831') ? 'Root saw proof-831' : 'Missing evidence';
    },
  });
  expect(requests).toBe(2);
  expect(run.results[0]).toContain('Returning before the job exits.');
  expect(run.responseText).toBe('Root saw proof-831');
  const notices = run.parentSession.messages.filter(m => m.role === 'custom' && m.customType === 'bitter-pi:job-exit');
  expect(notices).toHaveLength(1);
  const evidence = JSON.parse(String(notices[0].content).split('\n')[1]);
  expect(evidence).toMatchObject({ id, reason: 'exit', exitCode: 23, output: 'proof-831' });
  expect(readFileSync(evidence.outputFile, 'utf8')).toBe('proof-831');
  await run.dispose();
  expect(existsSync(evidence.outputFile)).toBe(false);
});

posix('stops only jobs of the explicitly cancelled invocation, not its previous run under the same ID', async () => {
  const workspace = project();
  const started = Promise.withResolvers<void>();
  const ids: string[] = [];
  let turns = 0;
  const run = await runPrintMode({
    workspace, extensionPaths: [jobs],
    async respond(ctx, options) {
      if (!isSubagentContext(ctx)) return 'ready';
      if (++turns % 2) return fauxToolCall('job_run', { command: 'exec sleep 30', wakeOnExit: true });
      ids.push(JSON.parse(toolResults(ctx, 'job_run').at(-1)!).id);
      if (ids.length === 1) return 'launched';
      started.resolve();
      await new Promise(resolve => options!.signal!.addEventListener('abort', resolve, { once: true }));
      return 'discarded';
    },
  });
  const parent = run.parentSession;
  expect(await execute(parent, 'agent', launch().arguments)).toMatchObject({ result: 'launched' });
  await execute(parent, 'agent', { resume: 'job-owner', description: 'continue', prompt: 'more', run_in_background: true });
  await started.promise;
  expect(await execute(parent, 'agent_stop', { agent_id: 'job-owner' })).toMatchObject({ status: 'stopped' });
  expect(await execute(parent, 'job_read', { id: ids[1], waitSeconds: 5 })).toMatchObject({ state: 'finished', wake: 'off', reason: 'cancelled' });
  expect(await execute(parent, 'job_read', { id: ids[0] })).toMatchObject({ state: 'running', wake: 'enabled' });
  await run.dispose();
});

it('never starts a separate root when a child discovers Agents and Jobs by itself', async () => {
  const workspace = project();
  workspace.extensions(jobs, fileURLToPath(new URL('../../extensions/agents.ts', import.meta.url)));
  workspace.profile('solo');
  let names: string[] = [];
  await runPrintMode({
    workspace,
    respond: delegate(agentCall({ subagent_type: 'solo', prompt: 'inventory', description: 'inventory', run_in_background: false }), ctx => {
      names = tools(ctx);
      return 'done';
    }),
  });
  expect(names).toContain('read');
  expect(names).not.toContain('agent');
  expect(names).not.toContain('job_list');
});

it('captures each invocation at dispatch but reuses the installed bridge on live resume', async () => {
  const eventBus = createEventBus();
  const events: string[] = [], lines: Lineage[] = [];
  eventBus.on('bitter-pi:jobs:bind', data => {
    const { attach, line } = data as { attach: (bridge: JobBridge) => void; line: Lineage };
    events.push('bind');
    lines.push(line);
    const index = lines.length;
    attach({
      install() { events.push('install'); },
      open(line) { events.push(`open ${index} for ${lines.indexOf(line) + 1}`); },
      close() { events.push('close'); },
    });
  });
  let calls = 0;
  const run = await runPrintMode({
    eventBus,
    respond(ctx) {
      if (isSubagentContext(ctx)) return ++calls === 1 ? 'first' : fauxAssistantMessage([], { stopReason: 'error', errorMessage: 'test rejection' });
      const results = toolResults(ctx);
      if (!results.length) return launch();
      if (results.length === 1) return agentCall({ resume: 'job-owner', description: 'continue', prompt: 'explicit resume', run_in_background: false });
      return results[1];
    },
  });
  expect(run.results[1]).toContain('test rejection');
  expect(calls).toBe(2);
  expect(events).toEqual(['bind', 'install', 'open 1 for 1', 'close', 'bind', 'open 1 for 2', 'close']);
  expect(lines[0]).not.toBe(lines[1]);
  for (const line of lines) {
    expect(line).toMatchObject({ depth: 1, allowedSubagents: 'all' });
    expect(line.cancelled).toBeUndefined();
  }
});

it.each([false, true])('captures Jobs generation before queueing and refreshes it only on a new invocation (queued resume: %s)', async resume => {
  const workspace = project({ maxConcurrent: 1, rememberAgents: false });
  writeFileSync(join(workspace.agentDir, 'settings.json'), JSON.stringify({ defaultTools: ['+codemode'] }));
  const held = Promise.withResolvers<string>();
  const attempts: string[] = [];
  let warm = resume, dispatch = true;
  const { parentSession: parent } = await runPrintMode({
    workspace, extensionPaths: [jobs],
    respond(ctx) {
      if (!isSubagentContext(ctx)) return 'root';
      if (firstUserText(ctx) === 'hold') return held.promise;
      if (warm) { warm = false; return 'parked'; }
      if (dispatch) { dispatch = false; return fauxToolCall('job_run', { code: 'return "proof"' }); }
      dispatch = true;
      const receipt = toolResults(ctx, 'job_run').at(-1)!;
      attempts.push(receipt);
      return receipt;
    },
  });
  const tree = parent.sessionManager;
  const other = tree.getBranch()[0].id;
  const start = launch().arguments;
  const again = { resume: 'job-owner', description: 'continue', prompt: 'continue', run_in_background: false };
  if (resume) expect(await execute(parent, 'agent', start)).toMatchObject({ result: 'parked' });
  const first = execute(parent, 'agent', { ...start, name: 'hold', prompt: 'hold' });
  const queued = execute(parent, 'agent', resume ? again : start);
  const original = tree.getLeafId()!;
  try {
    expect(await execute(parent, 'agent_result', { agent_id: 'job-owner' })).toMatchObject({ status: 'queued' });
    await parent.navigateTree(other);
  } finally { held.resolve('released'); }
  await Promise.all([first, queued]);
  expect(attempts[0]).toContain('unavailable');
  expect(await execute(parent, 'job_list', { includeFinished: true })).toMatchObject({ items: [] });
  await parent.navigateTree(original);
  const resumed = await execute(parent, 'agent', again);
  expect(resumed).toMatchObject({ status: 'completed' });
  const { id } = JSON.parse(resumed.result);
  expect(await execute(parent, 'job_read', { id, waitSeconds: 5 })).toMatchObject({ reason: 'completed', output: expect.stringContaining('proof') });
});
