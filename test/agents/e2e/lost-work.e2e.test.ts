import { readdirSync, utimesSync } from 'node:fs';
import { join } from 'node:path';
import { fauxToolCall } from '@earendil-works/pi-ai';
import { SessionManager } from '@earendil-works/pi-coding-agent';
import { expect, it, vi } from 'vitest';
import { agentCall, execute, isSubagentContext, project, receiptId, runPrintMode } from '../helpers/print-mode-runner.ts';

// Quit during an actual tool call. A normal headless prompt would wait for the child.
async function interruptAudit() {
  const workspace = project();
  const { cwd, sessionDir } = workspace;
  const first = SessionManager.create(cwd, sessionDir);
  const childDir = join(sessionDir, first.getSessionId());
  let started = false;
  const run = await runPrintMode({
    workspace,
    prompt: 'Start the audit.',
    sessionManager: first,
    respond(ctx) {
      if (isSubagentContext(ctx)) {
        started = true;
        return fauxToolCall('bash', { command: 'sleep 60' });
      }
      if (ctx.messages.some(message => message.role === 'toolResult')) return 'started';
      return agentCall({
        prompt: 'LOST-AGENT-MARKER audit the parser', description: 'Audit the parser', run_in_background: true,
      });
    },
    async duringTurn(_parent, shutdown) {
      await vi.waitFor(() => {
        expect(started).toBe(true);
        expect(readdirSync(childDir).some(file => file.endsWith('.jsonl'))).toBe(true);
      }, { timeout: 15_000 });
      await shutdown();
    },
  });
  const id = receiptId(run.results[0]);
  await run.dispose();
  const file = first.getSessionFile();
  if (!file) throw new Error('Parent session was not saved');
  return { workspace, id, file, childDir };
}

it('notifies the reopened parent, resumes the same child history and returns its live result via agent_result', async () => {
  const { workspace, id, file } = await interruptAudit();
  const parentContexts: string[] = [];
  const childContexts: string[] = [];
  const run = await runPrintMode({
    workspace,
    sessionManager: SessionManager.open(file, workspace.sessionDir),
    prompt: 'What happened to the audit?',
    respond(ctx) {
      const transcript = JSON.stringify(ctx.messages);
      if (isSubagentContext(ctx)) {
        childContexts.push(transcript);
        return 'RESUMED-REPORT';
      }
      parentContexts.push(ctx.messages.flatMap(m => m.role !== 'user' ? [] : typeof m.content === 'string'
        ? [m.content] : m.content.flatMap(b => b.type === 'text' ? [b.text] : [])).join('\n'));
      if (transcript.includes('RESUMED-REPORT')) return 'the audit is back on track';
      return agentCall({
        prompt: 'Status report, then continue.', description: 'Audit the parser', resume: id, run_in_background: false,
      });
    },
  });
  expect(parentContexts[0]).toContain('"stopReason":"session_end"');
  expect(parentContexts[0]).toContain('"resumable":true');
  expect(parentContexts[0]).toContain(`"id":"${id}"`);
  expect(childContexts.some(context => context.includes('LOST-AGENT-MARKER'))).toBe(true);
  expect(run.responseText).toBe('the audit is back on track');
  const reply = await execute(run.parentSession, 'agent_result', { agent_id: id });
  expect(reply).toMatchObject({ id, status: 'completed', result: 'RESUMED-REPORT' });
  expect(reply).not.toHaveProperty('saved');
});

it('keeps the newer child JSONL under the parent ID, outside --continue and /resume', async () => {
  const { workspace, file, childDir } = await interruptAudit();
  const child = readdirSync(childDir).find(name => name.endsWith('.jsonl'));
  expect(child).toBeDefined();
  const later = new Date(Date.now() + 60_000);
  utimesSync(join(childDir, child!), later, later);
  const { cwd, sessionDir } = workspace;
  expect(SessionManager.continueRecent(cwd, sessionDir).getSessionFile()).toBe(file);
  expect((await SessionManager.list(cwd, sessionDir)).map(session => session.path)).toEqual([file]);
});

it('returns the saved record from agent_result if nobody resumed the lost agent', async () => {
  const { workspace, id, file } = await interruptAudit();
  const run = await runPrintMode({
    workspace,
    sessionManager: SessionManager.open(file, workspace.sessionDir),
    prompt: 'Hello again.',
    respond: () => 'noted',
  });
  expect(await execute(run.parentSession, 'agent_result', { agent_id: id })).toMatchObject({
    id, status: 'stopped', stopReason: 'session_end', saved: true,
  });
});
