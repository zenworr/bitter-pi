import { mkdirSync, mkdtempSync, readdirSync, readFileSync, utimesSync } from 'node:fs';
import { join } from 'node:path';
import { fauxToolCall } from '@earendil-works/pi-ai';
import { SessionManager } from '@earendil-works/pi-coding-agent';
import { expect, it, vi } from 'vitest';
import { locations, materialize } from '../../../src/archive/archive.mjs';
import { agentCall, collect, firstUserText, isSubagentContext, project, receiptId, runAgent, runPrintMode } from '../helpers/print-mode-runner.ts';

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
        prompt: 'LOST-AGENT-MARKER audit the parser', description: 'Audit the parser', notify: true,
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

it('notifies the reopened parent, resumes the same child history and returns its live result via wait', async () => {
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
      if (parentContexts.length>1) return fauxToolCall('wait',{completionOf:id});
      return agentCall({
        prompt: 'Status report, then continue.', description: 'Audit the parser', resume: id, notify: false,
      });
    },
  });
  expect(parentContexts[0]).toContain('"stopReason":"session_end"');
  expect(parentContexts[0]).toContain('"resumable":true');
  expect(parentContexts[0]).toContain(`"id":"${id}"`);
  expect(childContexts.some(context => context.includes('LOST-AGENT-MARKER'))).toBe(true);
  expect(run.responseText).toBe('the audit is back on track');
  const reply = await collect(run.parentSession,id);
  expect(reply).toMatchObject({ id, state: 'completed', result: 'RESUMED-REPORT' });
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

it('returns the saved record from wait if nobody resumed the lost agent', async () => {
  const { workspace, id, file } = await interruptAudit();
  const run = await runPrintMode({
    workspace,
    sessionManager: SessionManager.open(file, workspace.sessionDir),
    prompt: 'Hello again.',
    respond: () => 'noted',
  });
  expect(await collect(run.parentSession,id)).toMatchObject({
    id, state: 'stopped', stopReason: 'session_end', saved: true,
  });
});

it.each([false, true])('keeps child transcripts out of the session picker and Archive (saved parent: %s)', async saved => {
  const workspace = project();
  const { cwd, agentDir, sessionDir } = workspace;
  workspace.profile('worker');
  workspace.profile('writer', 'persist_session: true');
  const manager = saved ? SessionManager.create(cwd, sessionDir) : SessionManager.inMemory(cwd);
  const run = await runPrintMode({
    workspace, sessionManager: manager, prompt: 'PARENT_MARKER',
    respond: ctx => isSubagentContext(ctx) ? firstUserText(ctx) : 'ready',
  });
  for (const [type, isolated] of [['worker', false], ['worker', true], ['writer', false]] as const) {
    const result = await runAgent(run.parentSession, {
      subagent_type: type, description: 'test', prompt: 'CHILD_MARKER', isolated, inherit_context: true,
    });
    expect(result).toMatchObject({ state: 'completed', result: expect.stringContaining('CHILD_MARKER') });
    if (isolated) expect(result.result).toContain('PARENT_MARKER');
  }
  await run.dispose();
  const files = readdirSync(sessionDir, { recursive: true }).filter(f => f.endsWith('.jsonl'));
  expect.soft(files).toHaveLength(saved ? 4 : 0);
  const picker = await SessionManager.list(cwd, sessionDir);
  expect.soft(picker.map(s => s.path)).toEqual(saved ? [manager.getSessionFile()] : []);
  const roots = { ...locations(agentDir, {}), pi: sessionDir };
  mkdirSync(roots.cache, { recursive: true });
  const view = materialize(roots, mkdtempSync(join(roots.cache, 'read-')));
  const text = readFileSync(view.path, 'utf8');
  expect.soft(text).not.toContain('CHILD_MARKER');
  if (saved) expect(text).toContain('PARENT_MARKER');
  else expect(text).toBe('');
});
