import { setTimeout as sleep } from 'node:timers/promises';
import { getCurrentSystemPrompt, type Context } from '@earendil-works/pi-ai';
import { createEventBus } from '@earendil-works/pi-coding-agent';
import { expect, it } from 'vitest';
import {
  agentCall, delegate, collect, firstUserText, isSubagentContext, poll,
  project, receiptId, runPrintMode, toolResults,
} from './helpers/print-mode-runner.ts';

const greet = (notify: boolean) => agentCall({
  description: 'greet', prompt: 'Say hello.', notify,
});

it('records the resolved child model and thinking level', async () => {
  const run = await runPrintMode({ respond: delegate(greet(true), () => 'CHILD_GREETING_OK') });
  const record = await collect(run.parentSession, receiptId(run.results[0])) as { model: string };
  expect(record).toMatchObject({
    state: 'completed', result: 'CHILD_GREETING_OK', model: 'faux/faux-1', thinking: expect.stringMatching(/\S/),
  });
  const [provider, id] = record.model.split('/');
  expect(run.parentSession.modelRuntime.getPhysicalModel(provider, id)?.name).toBe('faux-1');
});

it('returns a quiet result through wait and the parent answer', async () => {
  const run = await runPrintMode({ respond: delegate(greet(false), () => 'CHILD_GREETING_OK') });
  expect(run.results).toHaveLength(1);
  expect(run.waited[0]).toContain('CHILD_GREETING_OK');
  expect(run.responseText).toContain('CHILD_GREETING_OK');
  expect(run.modelCalls).toBeGreaterThanOrEqual(3);
});

it('keeps the parent open for a late background report', async () => {
  const run = await runPrintMode({
    async respond(ctx) {
      if (isSubagentContext(ctx)) {
        await sleep(80);
        return 'CHILD_BG_RAN';
      }
      if (JSON.stringify(ctx.messages).includes('CHILD_BG_RAN')) return 'Parent relays: CHILD_BG_RAN';
      return toolResults(ctx).length ? 'Started; waiting for it.' : greet(true);
    },
  });
  expect(JSON.parse(run.results[0])).toEqual({
    id: expect.any(String), invocation: 1, state: 'running', freeSlots: 9, slotLimit: 10, depth: 1, maxDepth: null,
    builtins: ['read', 'bash', 'edit', 'write'],
  });
  const notices = run.parentSession.messages.flatMap(m => m.role === 'custom' && m.customType === 'bitter-pi:mail'
    ? [JSON.parse(String(m.content))] : []);
  expect(notices).toMatchObject([{ from: receiptId(run.results[0]), invocation:1, completion: {state:'completed',result:'CHILD_BG_RAN'} }]);
  expect(run.modelCalls).toBeGreaterThanOrEqual(4);
  expect(run.responseText).toContain('Parent relays: CHILD_BG_RAN');
});

it.each(['.pi', '.agents'])('loads a profile body from %s/agents into the child prompt', async source => {
  const workspace = project();
  const marker = 'SPYMARKER_FRONTMATTER_REACHED_CHILD';
  workspace.profile('echo-spy', '', marker, source);
  const call = agentCall({ subagent_type: 'echo-spy', description: 'echo', prompt: 'Report.', notify: false });
  const run = await runPrintMode({
    workspace,
    respond: delegate(call, ctx => getCurrentSystemPrompt(ctx.messages).includes(marker) ? marker : 'MISSING'),
  });
  expect(run.results).toHaveLength(1);
  expect(run.waited[0]).toContain(marker);
  expect(run.waited[0]).not.toMatch(/MISSING|Unknown agent type/i);
});

it('keeps colored badges out of the parent transcript', async () => {
  const workspace = project();
  workspace.profile('painted', 'name: Painted Agent');
  const call = agentCall({ subagent_type: 'Painted Agent', description: 'paint', prompt: 'Report.', notify: false });
  const run = await runPrintMode({ workspace, respond: delegate(call, () => 'Painted Agent reporting in.') });
  expect(run.waited[0]).toContain('Painted Agent reporting in.');
  expect(run.waited[0]).not.toContain('\u001b');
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
  expect(replies).toStrictEqual([{ busy: false, running: false }]);
  query();
  expect(replies).toHaveLength(1);
});

it('leaves cache policy to Pi for both parent and child requests', async () => {
  const workspace = project();
  const parent: unknown[] = [];
  const child: unknown[] = [];
  const call = agentCall({
    description: 'cache', prompt: 'Reply.', notify: false,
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

it('launches two workers, collects both and checks an authored profile in one conversation', async () => {
  const workspace = project();
  workspace.profile('worker');
  workspace.profile('inspector', 'tools: read, grep, find, ls', 'Inspect files without making changes.');
  const run = await runPrintMode({
    workspace,
    respond(ctx: Context) {
      if (isSubagentContext(ctx)) return firstUserText(ctx).toUpperCase() + '_OK';
      const receipts = toolResults(ctx), waits = toolResults(ctx, 'wait');
      if (!receipts.length) return ['first','second'].map(prompt => agentCall({ subagent_type:'worker', prompt, description: prompt, notify:false }));
      if (waits.length < receipts.length) return poll(receipts[waits.length]);
      if (receipts.length === 2) return agentCall({ prompt:'inspect', description:'third', subagent_type:'inspector', notify:false });
      return waits.join(' ');
    },
  });
  expect(run.results).toHaveLength(3);
  expect(run.responseText).toMatch(/FIRST_OK.*SECOND_OK.*INSPECT_OK/s);
});
