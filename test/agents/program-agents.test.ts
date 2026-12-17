import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { fauxToolCall } from '@earendil-works/pi-ai';
import { createEventBus, SessionManager, type AgentSession } from '@earendil-works/pi-coding-agent';
import { expect, it, onTestFinished, vi } from 'vitest';
import type { Lineage, ProgramAgents } from '../../src/shared/children.ts';
import {
  execute, firstUserText, isSubagentContext, project, runPrintMode, toolResults, tools,
} from './helpers/print-mode-runner.ts';

const jobs = fileURLToPath(new URL('../../extensions/jobs.ts', import.meta.url));
const task = { subagent_type: 'worker', prompt: 'review', description: 'review' };
async function read(parent: AgentSession, id: string) {
  const result = await execute(parent, 'job_read', { id, waitSeconds: 10 });
  expect(result, JSON.stringify(result)).toMatchObject({ state: 'finished', reason: 'completed' });
  return JSON.parse(result.output.split('Output:\n')[1]);
}

it('collects foreground and background answers without synthetic history, parent notifications or double charges', async () => {
  const workspace = project({ maxConcurrent: 2, maxSubagentDepth: 0 });
  workspace.profile('worker', 'inherit_context: true');
  const inputs: string[] = [], grants: string[][] = [];
  const { parentSession: parent } = await runPrintMode({
    workspace, extensionPaths: [jobs], codemode: true,
    respond(ctx) {
      if (!isSubagentContext(ctx)) return 'ready';
      inputs.push(firstUserText(ctx));
      grants.push(tools(ctx));
      return `answer: ${firstUserText(ctx)}`;
    },
  });
  const { id } = await execute(parent, 'job_run', { code: `
    const task = ${JSON.stringify(task)};
    const first = await tools.agent({ ...task, run_in_background: true });
    const second = await tools.agent({ ...task, run_in_background: false, prompt: 'check' });
    const result = await tools.agent_result({ agent_id: first.id, wait: true });
    return [result, second];
  ` });
  const results = await read(parent, id);
  expect(results).toMatchObject([
    { status: 'completed', result: 'answer: review', inheritContext: false },
    { status: 'completed', result: 'answer: check', inheritContext: false },
  ]);
  expect(inputs.sort()).toEqual(['check', 'review']);
  for (const names of grants) {
    expect(names).not.toContain('parent_history');
    expect(names).not.toContain('agent');
  }
  expect(await execute(parent, 'agent_result')).toMatchObject({ count: 0 });
  const entries = parent.sessionManager.getBranch();
  expect(entries.filter(e => e.type === 'usage')).toMatchObject([{ kind: 'subagent' }, { kind: 'subagent' }]);
  expect(entries.filter(e => e.type === 'custom' && e.customType === 'subagents:record')).toHaveLength(0);
  expect(parent.messages.some(m => m.role === 'custom' && m.customType === 'subagent-notification')).toBe(false);
  expect(parent.extensionRunner.hasHandlers('turn_end')).toBe(false);
});

it('keeps the settled creator’s delegation and depth through nested programs', async () => {
  const workspace = project({ maxSubagentDepth: 2 });
  writeFileSync(join(workspace.agentDir, 'settings.json'), JSON.stringify({ defaultTools: ['+codemode'] }));
  workspace.profile('lead', 'model: faux/creator\nallowed_subagents: worker\ndisallowed_tools: [agent_stop, mcp__example__secret]');
  workspace.profile('worker', 'allowed_subagents: all');
  workspace.profile('other');
  const eventBus = createEventBus();
  const lines: Lineage[] = [];
  eventBus.on('bitter-pi:agents:program', data => { lines.push((data as { line: Lineage }).line); });
  let creatorDone = false, granted: string[] = [], workerRanAfterExit = false;
  const nested = `
    const task = ${JSON.stringify(task)};
    let denied;
    try { denied = await tools.agent({ ...task, subagent_type: 'other' }); }
    catch (e) { denied = String(e); }
    return { denied, answer: await tools.agent({ ...task, run_in_background: false }) };
  `;
  const { parentSession: parent } = await runPrintMode({
    workspace, eventBus, extensionPaths: [jobs], codemode: true,
    respond(ctx) {
      if (!isSubagentContext(ctx)) return 'ready';
      if (firstUserText(ctx) === 'launch') {
        const [receipt] = toolResults(ctx, 'job_run');
        if (receipt) return receipt;
        return fauxToolCall('job_run', { timeoutSeconds: 10, code: `
          while (!JSON.stringify(await tools.ls({ path: '.' })).includes('release')) await tools.sleep({ seconds: .02 });
          return await tools.job_run({ code: ${JSON.stringify(nested)} });
        ` });
      }
      workerRanAfterExit = creatorDone;
      granted = tools(ctx);
      return 'allowed worker';
    },
  });
  const lead = await execute(parent, 'agent', { ...task, subagent_type: 'lead', prompt: 'launch', run_in_background: false });
  expect(lead, JSON.stringify(lead)).toMatchObject({ status: 'completed' });
  creatorDone = true;
  writeFileSync(join(workspace.cwd, 'release'), 'go');
  const child = await read(parent, JSON.parse(lead.result).id);
  const answer = await read(parent, child.id);
  expect(JSON.stringify(answer.denied)).toContain('Nested agent not allowed: other');
  expect(answer.answer).toMatchObject({ status: 'completed', result: 'allowed worker', model: 'faux/creator' });
  expect(workerRanAfterExit).toBe(true);
  expect(granted).toContain('job_run');
  expect(granted).not.toContain('agent');
  expect(lines).toHaveLength(2);
  expect(lines[1].parent).toBe(lines[0]);
  expect(lines[0].parent).toMatchObject({ depth: 1, allowedSubagents: ['worker'], excludeTools: ['agent_stop', 'mcp__example__secret'] });
});

it.each(['return', 'throw', 'agent_stop', 'job_cancel', 'nested', 'late'])('%s: stops a program’s outstanding agent, propagating only explicit stops to its job', async end => {
  const workspace = project({ maxConcurrent: 3 });
  writeFileSync(join(workspace.agentDir, 'settings.json'), JSON.stringify({ defaultTools: ['+codemode'] }));
  workspace.profile('worker', 'allowed_subagents: worker');
  let descendant = '', aborted = false;
  const started = Promise.withResolvers<void>();
  const { parentSession: parent } = await runPrintMode({
    workspace, extensionPaths: [jobs], codemode: true,
    async respond(ctx, options) {
      if (!isSubagentContext(ctx)) return 'ready';
      if (firstUserText(ctx) === 'collect') {
        await started.promise;
        return 'collected';
      }
      if ((end === 'nested' || end === 'late') && firstUserText(ctx) === 'review') {
        if (toolResults(ctx).length) return 'waiting';
        return fauxToolCall('agent', { ...task, prompt: 'grandchild', run_in_background: end === 'late' });
      }
      const [receipt] = toolResults(ctx, 'job_run');
      if (!receipt) return fauxToolCall('job_run', { timeoutSeconds: 15, code: `
        while (!JSON.stringify(await tools.ls({ path: '.' })).includes('release')) await tools.sleep({ seconds: .02 });
        return { survived: true };
      ` });
      descendant = JSON.parse(receipt).id;
      started.resolve();
      await new Promise(resolve => options!.signal!.addEventListener('abort', resolve, { once: true }));
      if (end === 'late') await delay(20);
      aborted = true;
      return 'discarded';
    },
  });
  const { id } = await execute(parent, 'job_run', { timeoutSeconds: 15, code: `
    const task = { ...${JSON.stringify(task)}, run_in_background: true };
    const live = await tools.agent(task);
    const next = await tools.agent({ ...task, prompt: 'collect' });
    const answer = await tools.agent_result({ agent_id: next.id, wait: true });
    if (answer.result !== 'collected') throw Error('missing sibling answer');
    ${end === 'throw' ? "throw Error('program rejected');" : ''}
    ${end === 'agent_stop' ? 'return await tools.agent_stop({ agent_id: live.id });' : ''}
    ${end === 'job_cancel' ? 'await tools.sleep({ seconds: 30 });' : ''}
    return { answer: answer.result, status: (await tools.agent_result({ agent_id: live.id })).status };
  ` });
  if (end === 'job_cancel') {
    await started.promise;
    expect(await execute(parent, 'job_cancel', { id })).toMatchObject({ changed: true });
    expect(await execute(parent, 'job_read', { id, waitSeconds: 10 })).toMatchObject({ state: 'finished', reason: 'cancelled' });
  } else if (end === 'throw') {
    expect(await execute(parent, 'job_read', { id, waitSeconds: 10 })).toMatchObject({
      state: 'finished', reason: 'script_error', output: expect.stringContaining('program rejected'),
    });
  } else {
    expect(await read(parent, id)).toMatchObject(end === 'agent_stop' ? { status: 'stopped' } : { answer: 'collected', status: 'running' });
  }
  expect(aborted).toBe(true);
  expect(await execute(parent, 'agent_result')).toMatchObject({ count: 0 });
  if (end === 'job_cancel' || end === 'agent_stop') {
    expect(await execute(parent, 'job_read', { id: descendant, waitSeconds: 10 })).toMatchObject({ state: 'finished', reason: 'cancelled' });
  } else {
    writeFileSync(join(workspace.cwd, 'release'), 'go');
    expect(await read(parent, descendant)).toEqual({ survived: true });
  }
});

function observeChildren(workspace: ReturnType<typeof project>, hook: (event: string) => void) {
  const fixture = join(workspace.agentDir, 'lifecycle.mjs');
  writeFileSync(fixture, `import { registerSessionResourceCleanup } from '@earendil-works/pi-ai';
    export default pi => pi.on('session_start', (_, { sessionManager: m }) => {
      const name = m.getSessionName()?.split('#')[0] ?? 'job', id = m.getSessionId();
      const notify = globalThis.childLifecycle;
      pi.on('session_shutdown', () => notify('shutdown:' + name));
      const off = registerSessionResourceCleanup(key => {
        if (key === id) { off(); notify('dispose:' + name); }
      });
    });`);
  workspace.extensions(fixture);
  vi.stubGlobal('childLifecycle', hook);
  onTestFinished(() => { vi.unstubAllGlobals(); });
}

it.each(['return', 'throw'])('%s: closes the delegate queue before the job SDK shutdown releases a slot', async end => {
  const workspace = project({ maxConcurrent: 1 });
  workspace.profile('worker');
  const held = Promise.withResolvers<string>();
  const requests: string[] = [];
  observeChildren(workspace, async event => {
    if (event !== 'shutdown:job') return;
    held.resolve('released');
    // A foreground request behind the delegate proves the queue drained during shutdown.
    await execute(parent, 'agent', { ...task, prompt: 'probe', run_in_background: false });
  });
  const { parentSession: parent } = await runPrintMode({
    workspace, extensionPaths: [jobs], codemode: true,
    respond(ctx) {
      if (!isSubagentContext(ctx)) return 'ready';
      const prompt = firstUserText(ctx);
      requests.push(prompt);
      return prompt === 'holder' ? held.promise : 'done';
    },
  });
  const holder = execute(parent, 'agent', { ...task, prompt: 'holder', run_in_background: false });
  try {
    const { id } = await execute(parent, 'job_run', { code: `
      const queued = await tools.agent({ ...${JSON.stringify(task)}, run_in_background: true });
      if (queued.status !== 'queued') throw Error('Expected a queued child');
      ${end === 'throw' ? "throw Error('queued then failed');" : 'return queued.status;'}
    ` });
    expect(await execute(parent, 'job_read', { id, waitSeconds: 10 })).toMatchObject({
      state: 'finished', reason: end === 'throw' ? 'script_error' : 'completed',
      output: expect.stringContaining(end === 'throw' ? 'queued then failed' : 'queued'),
    });
    expect(requests).toEqual(['holder', 'probe']);
  } finally { held.resolve('cleanup'); await holder; }
});

it('shuts down and disposes completed delegates and their children at program exit, not ordinary agents', async () => {
  const workspace = project({ maxConcurrent: 2, maxSubagentDepth: 2 });
  workspace.profile('lead', 'allowed_subagents: worker');
  workspace.profile('worker');
  workspace.profile('ordinary');
  const events: string[] = [];
  observeChildren(workspace, event => { if (event.includes('subagent-')) events.push(event); });
  const { parentSession: parent, dispose } = await runPrintMode({
    workspace, extensionPaths: [jobs], codemode: true,
    respond(ctx) {
      if (firstUserText(ctx) === 'lead' && !toolResults(ctx).length) return fauxToolCall('agent', { ...task, run_in_background: false });
      return 'done';
    },
  });
  await execute(parent, 'agent', { ...task, subagent_type: 'ordinary', run_in_background: false });
  const { id } = await execute(parent, 'job_run', { code: `return await tools.agent({
    ...${JSON.stringify(task)}, subagent_type: 'lead', prompt: 'lead', run_in_background: false
  })` });
  expect(await read(parent, id)).toMatchObject({ status: 'completed' });
  expect(events).toHaveLength(4);
  for (const name of ['subagent-lead', 'subagent-worker']) {
    expect(events.filter(e => e.endsWith(name))).toEqual([`shutdown:${name}`, `dispose:${name}`]);
  }
  await dispose();
  expect(events.slice(4)).toEqual(['shutdown:subagent-ordinary', 'dispose:subagent-ordinary']);
});

it('disposes even a delegate that ignores cancellation and reports incomplete cleanup', async () => {
  const workspace = project();
  workspace.profile('worker');
  const events: string[] = [];
  observeChildren(workspace, event => { if (event.endsWith('subagent-worker')) events.push(event); });
  const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<string>();
  const { parentSession: parent } = await runPrintMode({
    workspace, extensionPaths: [jobs], codemode: true,
    respond(ctx) {
      if (!isSubagentContext(ctx)) return 'ready';
      entered.resolve();
      return release.promise;
    },
  });
  const { id } = await execute(parent, 'job_run', { code: `
    await tools.agent({ ...${JSON.stringify(task)}, run_in_background: true });
    await tools.sleep({ seconds: 30 });
  ` });
  try {
    await entered.promise;
    await execute(parent, 'job_cancel', { id });
    expect(await execute(parent, 'job_read', { id, waitSeconds: 10 })).toMatchObject({
      state: 'finished', reason: 'cleanup_error', error: expect.stringContaining('still settling'),
    });
    expect(events).toEqual(['shutdown:subagent-worker', 'dispose:subagent-worker']);
  } finally { release.resolve('discarded'); }
});

it('queues root launches at capacity, keeps sibling IDs private and drains queued work on program exit', async () => {
  const workspace = project({ maxConcurrent: 1 });
  workspace.profile('worker');
  const started = Promise.withResolvers<void>();
  const requests: string[] = [];
  const { parentSession: parent } = await runPrintMode({
    workspace, extensionPaths: [jobs], codemode: true,
    async respond(ctx, options) {
      if (!isSubagentContext(ctx)) return 'ready';
      const prompt = firstUserText(ctx);
      requests.push(prompt);
      if (prompt === 'after') return 'free slot';
      started.resolve();
      await new Promise(resolve => options!.signal!.addEventListener('abort', resolve, { once: true }));
      return 'discarded';
    },
  });
  const { id } = await execute(parent, 'job_run', { timeoutSeconds: 15, code: `
    const task = { ...${JSON.stringify(task)}, run_in_background: true };
    const live = await tools.agent(task);
    await tools.write({ path: 'agent-id', content: live.id });
    await tools.sleep({ seconds: 30 });
  ` });
  await started.promise;
  // A third party knowing the exact ID still cannot use the owner's controls.
  const agent_id = await vi.waitFor(() => {
    const id = readFileSync(join(workspace.cwd, 'agent-id'), 'utf8');
    expect(id).toBeTruthy();
    return id;
  }, { timeout: 5000 });
  const other = await execute(parent, 'job_run', { code: `
    const foreign = { agent_id: ${JSON.stringify(agent_id)} };
    const queued = await tools.agent({ ...${JSON.stringify(task)}, prompt: 'queued', run_in_background: true });
    const answer = { status: queued.status };
    for (const name of ['agent_result', 'agent_stop']) {
      try { answer[name] = await tools[name](foreign); } catch (e) { answer[name] = String(e); }
    }
    return answer;
  ` });
  const answer = await read(parent, other.id);
  expect(answer.status).toBe('queued');
  for (const name of ['agent_result', 'agent_stop']) expect(JSON.stringify(answer[name])).toContain('not owned');
  expect(await execute(parent, 'agent_result', { agent_id })).toMatchObject({ status: 'error' });
  await execute(parent, 'job_cancel', { id });
  expect(await execute(parent, 'job_read', { id, waitSeconds: 5 })).toMatchObject({ state: 'finished', reason: 'cancelled' });
  expect(await execute(parent, 'agent', { ...task, prompt: 'after', run_in_background: false })).toMatchObject({ result: 'free slot' });
  expect(requests).toEqual(['review', 'after']);
});

it('rejects nested program delegation immediately when its creator occupies the last slot', async () => {
  const workspace = project({ maxConcurrent: 1 });
  writeFileSync(join(workspace.agentDir, 'settings.json'), JSON.stringify({ defaultTools: ['+codemode'] }));
  workspace.profile('lead', 'allowed_subagents: worker');
  workspace.profile('worker');
  const { parentSession: parent } = await runPrintMode({
    workspace, extensionPaths: [jobs], codemode: true,
    respond(ctx) {
      if (!isSubagentContext(ctx)) return 'ready';
      const [receipt] = toolResults(ctx, 'job_run');
      if (!receipt) return fauxToolCall('job_run', { code: `return await tools.agent(${JSON.stringify(task)})` });
      const [read] = toolResults(ctx, 'job_read');
      return read ?? fauxToolCall('job_read', { id: JSON.parse(receipt).id, waitSeconds: 5 });
    },
  });
  const lead = await execute(parent, 'agent', { ...task, subagent_type: 'lead', run_in_background: false });
  expect(lead.result).toContain('Concurrent subagent limit reached (1)');
});

it('cancels running and queued agents before an uncooperative program tool unwinds', async () => {
  const workspace = project({ maxConcurrent: 1 });
  workspace.profile('worker');
  const slow = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  const fixture = join(workspace.agentDir, 'slow.mjs');
  writeFileSync(fixture, `export default pi => pi.registerTool({
    name: 'slow', label: 'slow', description: 'slow', parameters: { type: 'object', properties: {} },
    async execute() { await globalThis.slowJobCall(); return { content: [], details: {} }; }
  });`);
  workspace.extensions(fixture);
  vi.stubGlobal('slowJobCall', () => { slow.resolve(); return release.promise; });
  const entered = Promise.withResolvers<AbortSignal>();
  const requests: string[] = [];
  try {
    const { parentSession: parent } = await runPrintMode({
      workspace, extensionPaths: [jobs, fixture], codemode: true,
      async respond(ctx, options) {
        if (!isSubagentContext(ctx) || firstUserText(ctx) === 'ordinary') return 'ready';
        requests.push(firstUserText(ctx));
        const signal = options!.signal!;
        entered.resolve(signal);
        await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
        return 'stopped';
      },
    });
    await execute(parent, 'agent', { ...task, prompt: 'ordinary', run_in_background: false });
    const { id } = await execute(parent, 'job_run', { timeoutSeconds: 10, code: `
      const task = { ...${JSON.stringify(task)}, run_in_background: true };
      await tools.agent(task);
      const queued = await tools.agent({ ...task, prompt: 'queued' });
      if (queued.status !== 'queued') throw Error('Expected a queued child');
      await tools.slow({});
    ` });
    const [signal] = await Promise.all([entered.promise, slow.promise]);
    await parent.prompt('Root settles with only program-owned agents active.');
    expect(parent.extensionRunner.hasHandlers('turn_end')).toBe(false);
    expect(await execute(parent, 'job_cancel', { id })).toMatchObject({ changed: true });
    expect(signal.aborted).toBe(true);
    release.resolve();
    expect(await execute(parent, 'job_read', { id, waitSeconds: 5 })).toMatchObject({ reason: 'cancelled' });
    expect(requests).toEqual(['review']);
  } finally { release.resolve(); vi.unstubAllGlobals(); }
});

it('only binds the matching root and rechecks cancelled ancestry before a queued agent starts', async () => {
  const workspace = project({ maxConcurrent: 1 });
  workspace.profile('worker');
  const eventBus = createEventBus();
  const held = Promise.withResolvers<string>();
  const requests: string[] = [];
  const { parentSession: parent } = await runPrintMode({
    workspace, eventBus,
    respond(ctx) {
      if (!isSubagentContext(ctx)) return 'ready';
      requests.push(firstUserText(ctx));
      return held.promise;
    },
  });
  const ancestor: Lineage = { depth: 0, allowedSubagents: 'all', anchor: null };
  const line = { ...ancestor, parent: ancestor };
  const attach = vi.fn<(controls: ProgramAgents) => void>();
  eventBus.emit('bitter-pi:agents:program', { root: SessionManager.inMemory(), line, attach });
  expect(attach).not.toHaveBeenCalled();
  eventBus.emit('bitter-pi:agents:program', { root: parent.sessionManager, line, attach });
  expect(attach).toHaveBeenCalledOnce();
  const [owner] = attach.mock.calls[0];
  const call = async (name: string, args: object) => (await owner.tools.find(t => t.name === name)!.execute(
    name, args, undefined, undefined, parent.extensionRunner.createToolContext(name))).structuredContent;
  const first = execute(parent, 'agent', { ...task, prompt: 'first', run_in_background: false });
  try {
    const queued = await call('agent', { ...task, run_in_background: true });
    expect(queued).toMatchObject({ status: 'queued' });
    // The ancestor is cancelled before the program's own shutdown reaches Agents.
    ancestor.cancelled = true;
    held.resolve('released');
    await first;
    expect(await call('agent_result', { agent_id: queued.id, wait: true })).toMatchObject({ status: 'stopped' });
    expect(requests).toEqual(['first']);
  } finally { held.resolve('cleanup'); await owner.close(); }
});

it('resolves pins, explicit selections and allowed models against the root registry, not the driver', async () => {
  const workspace = project();
  workspace.profile('worker');
  workspace.profile('pinned', 'model: faux/creator');
  workspace.profile('restricted', 'model: [faux/creator]');
  const { parentSession: parent } = await runPrintMode({
    workspace, extensionPaths: [jobs], codemode: true,
    respond: () => 'done',
  });
  const { id } = await execute(parent, 'job_run', { code: `
    const run = (subagent_type, model) => tools.agent({ ...${JSON.stringify(task)}, subagent_type, model, run_in_background: false });
    const chosen = await run('worker', 'faux/creator');
    const pinned = await run('pinned', 'faux/faux-1');
    const allowed = await run('restricted', 'faux/creator');
    let denied;
    try { denied = await run('restricted', 'faux/faux-1'); } catch (e) { denied = String(e); }
    return { chosen, pinned, allowed, denied };
  ` });
  const result = await read(parent, id);
  for (const key of ['chosen', 'pinned', 'allowed']) {
    expect(result[key]).toMatchObject({ status: 'completed', model: 'faux/creator' });
  }
  expect(JSON.stringify(result.denied)).toContain('Model not allowed');
});
