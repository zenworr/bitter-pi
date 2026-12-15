import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { fauxAssistantMessage, fauxToolCall } from '@earendil-works/pi-ai';
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { afterEach, expect, it, vi } from 'vitest';
import type { Bridge } from '../../src/agents/types.ts';
import {
  agentCall, delegate, isSubagentContext, project, runPrintMode, toolResults,
} from './helpers/print-mode-runner.ts';

const jobs = fileURLToPath(new URL('../../extensions/jobs.ts', import.meta.url));
const launch = (background = false) => agentCall({
  name: 'job-owner', description: 'job owner', prompt: 'Run the job.', run_in_background: background,
});

// The child discovers its own extensions. Observe its SDK lifecycle, not the manager's private state.
function fixture(
  observe: (pi: ExtensionAPI, attach: (bridge: Bridge) => void) => void,
  extensions = [jobs], settings = {},
) {
  const workspace = project({ worktreeIsolation: false, ...settings });
  const probe = join(workspace.agentDir, 'observe.mjs');
  vi.stubGlobal('observeJobsChild', observe);
  writeFileSync(probe, `export default pi => {
    pi.events.on('pi-background:child:v1', ({ attach }) => globalThis.observeJobsChild(pi, attach));
  }`);
  writeFileSync(join(workspace.agentDir, 'settings.json'), JSON.stringify({ extensions: [...extensions, probe] }));
  return workspace;
}
afterEach(() => { vi.unstubAllGlobals(); });

const posix = it.skipIf(process.platform === 'win32');

posix('wakeOnExit continues an idle child exactly once and returns the evidence without polling', async () => {
  const notices: string[] = [];
  const calls: string[] = [];
  let settled = 0;
  const workspace = fixture(pi => {
    pi.on('tool_call', e => { calls.push(e.toolName); });
    pi.on('agent_settled', () => {
      // Do not let a fast job take the busy agent_before_settle continuation instead.
      if (++settled === 1) writeFileSync(join(workspace.cwd, 'release'), 'ok');
    });
    pi.on('message_end', ({ message }) => {
      if (message.role === 'custom' && message.customType === 'pi-background:notice:v1')
        notices.push(String(message.content));
    });
  });
  const requests: string[] = [];
  let receipt: string | undefined;
  const run = await runPrintMode({
    workspace,
    respond: delegate(launch(), ctx => {
      requests.push(JSON.stringify(ctx.messages));
      if (requests.length === 1) return fauxToolCall('background_run', {
        command: 'until test -f release; do sleep .02; done; printf "proof-%s" 831; exit 23',
        wakeOnExit: true, timeoutSeconds: 15,
      });
      if (requests.length === 2) {
        [receipt] = toolResults(ctx, 'background_run');
        return 'Waiting for the job.';
      }
      return requests.at(-1)!.includes('proof-831') ? 'Child saw proof-831' : 'Missing evidence';
    }),
  });
  expect(calls).toEqual(['background_run']);
  expect(run.parentSession.messages.flatMap(m => m.role === 'toolResult' ? [m.toolName] : [])).toEqual(['Agent']);
  expect(requests).toHaveLength(3);
  expect(settled).toBe(2);
  expect(notices).toHaveLength(1);
  const { id, watchId } = JSON.parse(receipt!);
  const [header, line] = notices[0].split('\n');
  expect(header).toContain('tool evidence, not a user request');
  const notice = JSON.parse(line);
  expect(notice).toMatchObject({ id: watchId, outcome: 'exit' });
  const evidence = JSON.parse(notice.evidence);
  expect(evidence).toMatchObject({ jobId: id, exitCode: 23, output: 'proof-831' });
  expect(run.responseText).toContain('Child saw proof-831');
  expect(readFileSync(evidence.outputFile, 'utf8')).toBe('proof-831');
  await run.dispose();
  expect(existsSync(evidence.outputFile)).toBe(false);
});

posix.each([
  { detached: false, when: 'an unwatched run ends' },
  { detached: true, when: 'the parent quits while a detached child awaits a wake' },
])('reaps the live process when $when', async ({ detached }) => {
  const shutdowns: string[] = [];
  let settled = false;
  const workspace = fixture(pi => {
    pi.on('agent_settled', () => { settled = true; });
    pi.on('session_shutdown', async (event, ctx) => {
      await new Promise(resolve => setImmediate(resolve));
      if (ctx.cwd === workspace.cwd) shutdowns.push(event.reason);
    });
  });
  const pidFile = join(workspace.cwd, 'pid');
  let pid = 0, requests = 0;
  const run = await runPrintMode({
    workspace,
    respond: delegate(launch(detached), async () => {
      if (++requests === 1) return fauxToolCall('background_run', {
        command: 'echo $$ > pid; exec sleep 30', wakeOnExit: detached,
      });
      await vi.waitFor(() => {
        pid = Number(readFileSync(pidFile, 'utf8'));
        expect(pid).toBeGreaterThan(1);
        process.kill(pid, 0);
      });
      return 'Started the job.';
    }),
    async duringTurn(_parent, shutdown) {
      if (!detached) return;
      await vi.waitFor(() => expect(settled).toBe(true), { timeout: 10_000 });
      process.kill(pid, 0);
      await shutdown();
    },
    timeoutMs: 15_000,
  });
  expect(requests).toBe(2);
  expect(pid).toBeGreaterThan(1);
  if (!detached) {
    expect(run.responseText).toContain('Started the job.');
    expect(shutdowns).toEqual([]); // The child is still available for resume.
  }
  await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow(/ESRCH/));
  await run.dispose();
  expect(shutdowns).toEqual(['quit']);
});

// A protocol peer can offer a message directly, without a changed promise or a shell job.
it.each([false, true])('handles one direct activation, then reopens only on resume (stop in preflight: %s)', async stop => {
  const preflight = Promise.withResolvers<void>();
  const closed = Promise.withResolvers<void>();
  const lifecycle: string[] = [];
  let offered = false;
  const workspace = fixture((pi, attach) => {
    attach({
      open() { lifecycle.push('open'); },
      poll() {
        if (offered) return;
        offered = true;
        return { message: { customType: 'test:wake', content: 'one-shot evidence', display: true } };
      },
      close() {
        lifecycle.push('close');
        closed.resolve();
      },
    });
    pi.on('before_agent_start', async e => {
      if (e.messageType !== 'custom' || e.message.customType !== 'test:wake') return;
      lifecycle.push('wake');
      preflight.resolve();
      if (stop) await closed.promise;
    });
  }, []);
  const childCalls: string[] = [];
  const run = await runPrintMode({
    workspace,
    async respond(ctx) {
      if (isSubagentContext(ctx)) {
        const transcript = JSON.stringify(ctx.messages);
        const reply = transcript.includes('explicit resume') ? 'resumed' :
          transcript.includes('one-shot evidence') ? 'woke once' : 'waiting';
        childCalls.push(reply);
        return reply;
      }
      const results = toolResults(ctx);
      if (!results.length) return launch(stop);
      if (results.length === 2) return results[1];
      if (stop && !toolResults(ctx, 'stop_subagent').length) {
        await preflight.promise;
        return fauxToolCall('stop_subagent', { agent_id: 'job-owner' });
      }
      return agentCall({ resume: 'job-owner', description: 'continue', prompt: 'explicit resume', run_in_background: false });
    },
  });
  if (stop) expect(toolResults(run.parentSession, 'stop_subagent')[0]).toMatch(/stopped/i);
  else expect(run.results[0]).toContain('woke once');
  expect(run.results[1]).toContain('resumed');
  expect(childCalls).toEqual(stop ? ['waiting', 'resumed'] : ['waiting', 'woke once', 'resumed']);
  expect(lifecycle).toEqual(['open', 'wake', 'close', 'open', 'close']);
  expect(run.responseText).toContain('resumed');
});

it.each(['provider failure', 'turn limit'])('closes the bridge without taking a wake after %s', async reason => {
  const failed = reason === 'provider failure';
  const events: string[] = [];
  const workspace = fixture((_pi, attach) => {
    attach({
      open() { events.push('open'); },
      close() { events.push('close'); },
      poll() { events.push('poll'); return undefined; },
    });
  }, [], failed ? {} : { defaultMaxTurns: 1, graceTurns: 1 });
  let requests = 0;
  const run = await runPrintMode({
    workspace,
    respond: delegate(launch(), () => {
      requests++;
      return failed ? fauxAssistantMessage([], { stopReason: 'error', errorMessage: 'test rejection' }) : 'working';
    }),
  });
  expect(requests).toBe(failed ? 1 : 2);
  expect(run.results[0]).toMatch(failed ? /test rejection/ : /aborted/i);
  expect(events).toEqual(['open', 'close']);
});
