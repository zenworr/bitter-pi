import { readdirSync, utimesSync } from 'node:fs';
import { join } from 'node:path';
import { fauxToolCall } from '@earendil-works/pi-ai';
import { createEventBus, SessionManager, type EventBus } from '@earendil-works/pi-coding-agent';
import { expect, it, vi } from 'vitest';
import { agentCall, isSubagentContext, project, receiptId, runPrintMode } from '../helpers/print-mode-runner.ts';

async function getAgent(bus: EventBus, agentId: string) {
  let reply: unknown;
  const unsubscribe = bus.on('subagents:rpc:get:reply:e2e', data => { reply = data; });
  try {
    bus.emit('subagents:rpc:get', { requestId: 'e2e', agentId });
    await vi.waitFor(() => expect(reply).toBeDefined(), { timeout: 5000 });
    return reply;
  } finally {
    unsubscribe();
  }
}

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

it('notifies the reopened parent, resumes the same child history and returns its live result via RPC', async () => {
  const { workspace, id, file } = await interruptAudit();
  const eventBus = createEventBus();
  const parentContexts: string[] = [];
  const childContexts: string[] = [];
  const run = await runPrintMode({
    workspace, eventBus,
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
  const reply = await getAgent(eventBus, id);
  expect(reply).toMatchObject({ success: true, data: { agent: { id, status: 'completed' } } });
  expect(reply).not.toHaveProperty('data.agent.saved');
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

it('answers RPC get from the saved record if nobody resumed the lost agent', async () => {
  const { workspace, id, file } = await interruptAudit();
  const eventBus = createEventBus();
  await runPrintMode({
    workspace, eventBus,
    sessionManager: SessionManager.open(file, workspace.sessionDir),
    prompt: 'Hello again.',
    respond: () => 'noted',
  });
  expect(await getAgent(eventBus, id)).toMatchObject({
    success: true, data: { agent: { id, status: 'stopped', stopReason: 'session_end', saved: true } },
  });
});
