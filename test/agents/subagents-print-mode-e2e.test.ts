import { setTimeout as sleep } from 'node:timers/promises';
import { getCurrentSystemPrompt, type Context } from '@earendil-works/pi-ai';
import { createEventBus } from '@earendil-works/pi-coding-agent';
import { expect, it } from 'vitest';
import {
  agentCall, delegate, execute, firstUserText, isSubagentContext, poll,
  project, receiptId, runPrintMode, toolResults,
} from './helpers/print-mode-runner.ts';

const greet = (background: boolean) => agentCall({
  description: 'greet', prompt: 'Say hello.', run_in_background: background,
});

it('records the resolved child model and thinking level', async () => {
  const run = await runPrintMode({ respond: delegate(greet(true), () => 'CHILD_GREETING_OK') });
  const record = await execute(run.parentSession, 'agent_result', { agent_id: receiptId(run.results[0]) }) as { model: string };
  expect(record).toMatchObject({
    status: 'completed', result: 'CHILD_GREETING_OK', model: 'faux/faux-1', thinking: expect.stringMatching(/\S/),
  });
  const [provider, id] = record.model.split('/');
  expect(run.parentSession.modelRuntime.getPhysicalModel(provider, id)?.name).toBe('faux-1');
});

it('returns a foreground result through the tool and the parent answer', async () => {
  const run = await runPrintMode({ respond: delegate(greet(false), () => 'CHILD_GREETING_OK') });
  expect(run.results).toHaveLength(1);
  expect(run.results[0]).toContain('CHILD_GREETING_OK');
  expect(run.responseText).toContain('CHILD_GREETING_OK');
  expect(run.modelCalls).toBeGreaterThanOrEqual(3);
});

it.each([0, 1])('keeps the parent open for a late background report (headlessWaitMinutes: %i)', async headlessWaitMinutes => {
  const run = await runPrintMode({
    workspace: project({ headlessWaitMinutes }),
    async respond(ctx) {
      if (isSubagentContext(ctx)) {
        await sleep(80);
        return 'CHILD_BG_RAN';
      }
      if (JSON.stringify(ctx.messages).includes('CHILD_BG_RAN')) return 'Parent relays: CHILD_BG_RAN';
      return toolResults(ctx).length ? 'Started; waiting for it.' : greet(true);
    },
  });
  expect(run.results[0]).toMatch(/background/i);
  const notices = run.parentSession.messages.flatMap(m => m.role === 'custom' && m.customType === 'subagent-notification'
    ? [JSON.parse(String(m.content))] : []);
  expect(notices).toMatchObject([{ id: receiptId(run.results[0]), status: 'completed', result: 'CHILD_BG_RAN' }]);
  expect(run.modelCalls).toBeGreaterThanOrEqual(4);
  expect(run.responseText).toContain('Parent relays: CHILD_BG_RAN');
});

it.each(['.pi', '.agents'])('loads a profile body from %s/agents into the child prompt', async source => {
  const workspace = project();
  const marker = 'SPYMARKER_FRONTMATTER_REACHED_CHILD';
  workspace.profile('echo-spy', '', marker, source);
  const call = agentCall({ subagent_type: 'echo-spy', description: 'echo', prompt: 'Report.', run_in_background: false });
  const run = await runPrintMode({
    workspace,
    respond: delegate(call, ctx => getCurrentSystemPrompt(ctx.messages).includes(marker) ? marker : 'MISSING'),
  });
  expect(run.results).toHaveLength(1);
  expect(run.results[0]).toContain(marker);
  expect(run.results[0]).not.toMatch(/MISSING|Unknown agent type/i);
});

it('keeps colored badges out of the parent transcript', async () => {
  const workspace = project();
  workspace.profile('painted', 'name: Painted Agent');
  const call = agentCall({ subagent_type: 'Painted Agent', description: 'paint', prompt: 'Report.', run_in_background: false });
  const run = await runPrintMode({ workspace, respond: delegate(call, () => 'Painted Agent reporting in.') });
  expect(run.results[0]).toContain('Painted Agent reporting in.');
  expect(run.results[0]).not.toContain('\u001b');
  for (const message of run.parentSession.messages) {
    if ('content' in message) expect(JSON.stringify(message.content)).not.toContain('\\u001b');
  }
});

it('rejects missing scripts instead of falling back to a real provider', async () => {
  await expect(runPrintMode({})).rejects.toThrow(/scripted responder/i);
});

it('restores the environment and unregisters the status listener after a stalled response', async () => {
  const env = () => [process.cwd(), process.env.HOME, process.env.PI_CODING_AGENT_DIR,
    process.env.PI_CODING_AGENT_SESSION_DIR, process.env.PI_OFFLINE];
  const before = env();
  const eventBus = createEventBus();
  const replies: unknown[] = [];
  const query = () => eventBus.emit('bitter-pi:agents:status', (status: unknown) => replies.push(status));
  await expect(runPrintMode({ eventBus, respond: () => new Promise(() => {}), timeoutMs: 300,
    async duringTurn() { query(); },
  })).rejects.toThrow(/print-mode runner timed out after 300ms/);
  expect(env()).toEqual(before);
  expect(replies).toStrictEqual([{ busy: false }]);
  query();
  expect(replies).toHaveLength(1);
});

it('leaves cache policy to Pi for both parent and child requests', async () => {
  const workspace = project();
  const parent: unknown[] = [];
  const child: unknown[] = [];
  const call = agentCall({
    description: 'cache', prompt: 'Reply.', run_in_background: false,
  });
  const route = delegate(call, () => 'ok');
  await runPrintMode({
    workspace,
    respond(ctx, options) {
      (isSubagentContext(ctx) ? child : parent).push(options?.cacheRetention);
      return route(ctx, options);
    },
  });
  expect(child.length).toBeGreaterThan(0);
  expect(child.every(value => value === undefined)).toBe(true);
  expect(parent.length).toBeGreaterThan(0);
  expect(parent.every(value => value === undefined)).toBe(true);
});

// Exercise the combined smoke scenario without requiring a login or a live model.
it('delegates foreground, retrieves background output by ID, then dispatches an authored profile in one session', async () => {
  const workspace = project();
  workspace.profile('worker');
  workspace.profile('inspector', 'tools: read, grep, find, ls', 'Inspect files without making changes.');
  const run = await runPrintMode({
    workspace,
    respond(ctx: Context) {
      if (isSubagentContext(ctx)) {
        const task = firstUserText(ctx);
        if (task === 'Inspect') return 'INSPECTED';
        return task === 'Foreground' ? 'FG_OK' : 'BG_OK';
      }
      const receipts = toolResults(ctx);
      if (!receipts.length) return agentCall({ subagent_type: 'worker', prompt: 'Foreground', description: 'first', run_in_background: false });
      if (receipts.length === 1) return agentCall({ subagent_type: 'worker', prompt: 'Background', description: 'second', run_in_background: true });
      const fetched = toolResults(ctx, 'agent_result');
      if (!fetched.length) return poll(receipts[1]);
      if (receipts.length === 2) {
        return agentCall({ prompt: 'Inspect', description: 'third', subagent_type: 'inspector', run_in_background: false });
      }
      return `SELF-SMOKE COMPLETE: ${receipts[0]} ${fetched[0]} ${receipts[2]}`;
    },
  });
  const calls = run.parentSession.messages.flatMap(message => message.role === 'assistant'
    ? message.content.flatMap(block => block.type === 'toolCall' && block.name === 'agent' ? [block.arguments] : [])
    : []);
  expect(calls).toMatchObject([
    { run_in_background: false }, { run_in_background: true }, { subagent_type: 'inspector' },
  ]);
  expect(run.results[1]).toMatch(/background/i);
  expect(toolResults(run.parentSession, 'agent_result')[0]).toContain('BG_OK');
  expect(run.responseText).toMatch(/SELF-SMOKE COMPLETE.*FG_OK.*BG_OK.*INSPECTED/s);
});
