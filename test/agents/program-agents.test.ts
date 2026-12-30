import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { fauxAssistantMessage, fauxToolCall, getCurrentSystemPrompt } from '@earendil-works/pi-ai';
import { createEventBus, type AgentSession, type EventBus } from '@earendil-works/pi-coding-agent';
import { expect, it, onTestFinished, vi } from 'vitest';
import type { Processes } from '../../src/shared/processes.ts';
import {
  execute, runAgent, collect, listing, firstUserText, isSubagentContext, project, runPrintMode, toolResults, tools,
} from './helpers/print-mode-runner.ts';

const jobs = fileURLToPath(new URL('../../extensions/jobs.ts', import.meta.url));
const task = { subagent_type: 'worker', prompt: 'review', description: 'review' };
function jobLine(bus: EventBus, parent: AgentSession, id: string) {
  let hub!: Processes;
  bus.emit('bitter-pi:processes', { manager: parent.sessionManager, accept: (value: Processes) => { hub = value; } });
  return hub.lookup(id, hub.root)!.line!;
}
async function read(parent: AgentSession, id: string) {
  const result = await collect(parent,id,10000);
  expect(result, JSON.stringify(result)).toMatchObject({ state: 'finished', reason: 'completed' });
  return JSON.parse(result.output.split('Output:\n')[1]);
}

it('identifies a job, its nested agent and a renamed resume without task labels', async () => {
  const workspace = project();
  workspace.profile('worker');
  const seen: { id: string; session: string; name: string }[] = [];
  vi.stubGlobal('monitorRuns', seen);
  onTestFinished(() => { vi.unstubAllGlobals(); });
  const fixture = join(workspace.agentDir, 'observe.ts');
  const helper = fileURLToPath(new URL('../../src/shared/monitor-client.ts', import.meta.url));
  writeFileSync(fixture, `import { monitorClient } from ${JSON.stringify(helper)};
    export default pi => pi.on('agent_start', (_, ctx) => { globalThis.monitorRuns.push(monitorClient(ctx, ctx.signal)); });`);
  workspace.extensions(fixture);
  const { parentSession } = await runPrintMode({ workspace, extensionPaths: [jobs], codemode: true, respond: () => 'ok' });
  const { id } = await execute(parentSession, 'job_run', { label: 'private label', code: `
    const task = ${JSON.stringify(task)};
    const child = await tools.agent_run({ ...task, name: 'First Worker', notify: false });
    await tools.wait({ completionOf: child.id });
    const next = await tools.agent_run({ ...task, resume: child.id, name: 'Renamed', notify: false });
    return (await tools.wait({ completionOf: next.id })).results[0];
  ` });
  expect(await read(parentSession, id)).toMatchObject({ state: 'completed' });
  expect(seen.map(c => c.name)).toEqual(['Job', 'First Worker', 'Renamed']);
  expect(new Set(seen.map(c => c.id)).size).toBe(3);
  expect(seen[1].session).toBe(seen[2].session);
  expect(seen[0].session).not.toBe(seen[1].session);
});

it('filters exact root-only files before loading JS jobs and nested agents, without modifying settings', async () => {
  const workspace = project();
  workspace.profile('lead', 'allowed_subagents: worker');
  workspace.profile('worker');
  const dir = join(workspace.agentDir, 'extensions');
  mkdirSync(dir);
  const hook = join(dir, 'hook.ts'), log = join(workspace.cwd, 'loads');
  const fixture = (name: string) => `import { appendFileSync } from 'node:fs';
    export default function() { appendFileSync(${JSON.stringify(log)}, '${name}'); }`;
  writeFileSync(hook, fixture('H'));
  writeFileSync(join(dir, 'neighbor.js'), fixture('N'));
  const settings = join(workspace.agentDir, 'settings.json');
  const original = JSON.stringify({ defaultTools: ['+codemode'], extensions: ['-extensions/disabled.ts'] });
  writeFileSync(settings, original);
  writeFileSync(join(dir, 'disabled.ts'), fixture('D'));
  const eventBus = createEventBus();
  const off = eventBus.on('bitter-pi:children:root-only', exclude => {
    if (typeof exclude !== 'function') return;
    exclude(hook);
    exclude('extensions/neighbor.js');
    exclude(join(dir, '*.js'));
    exclude('builtin:codemode');
    queueMicrotask(() => exclude(join(dir, 'neighbor.js'))); // Too late for this loader.
  });
  const { parentSession: parent } = await runPrintMode({
    workspace, eventBus, extensionPaths: [jobs], codemode: true,
    respond(ctx) {
      if (firstUserText(ctx) === 'lead' && !toolResults(ctx).length) return fauxToolCall('agent_run', { ...task, notify: false });
      return 'done';
    },
  });
  const { id } = await execute(parent, 'job_run', { code: `
    const child = await tools.agent_run({ subagent_type: 'lead', prompt: 'lead', description: 'lead', notify: false });
    return (await tools.wait({ completionOf: child.id })).results[0];
  ` });
  expect(await read(parent, id)).toMatchObject({ state: 'completed' });
  expect(readFileSync(log, 'utf8')).toBe('NNN'); // Program, lead and worker all loaded the neighbor.
  off();
  expect(await runAgent(parent, task)).toMatchObject({ state: 'completed' });
  expect([...readFileSync(log, 'utf8')].sort().join('')).toBe('HNNNN');
  expect(readFileSync(settings, 'utf8')).toBe(original);
});

it('collects quiet and notifying answers without synthetic history, parent notifications or double charges', async () => {
  const workspace = project({ maxConcurrent: 2, maxSubagentDepth: 0 });
  workspace.profile('worker', 'inherit_context: true');
  const inputs: string[] = [], grants: string[][] = [];
  const eventBus = createEventBus();
  const launched: unknown[] = [], ended: unknown[] = [];
  eventBus.on('bitter-pi:agents:start', e => { launched.push(e); });
  eventBus.on('bitter-pi:agents:end', e => { ended.push(e); });
  const { parentSession: parent } = await runPrintMode({
    workspace, eventBus, extensionPaths: [jobs], codemode: true,
    respond(ctx) {
      if (!isSubagentContext(ctx)) return 'ready';
      inputs.push(firstUserText(ctx));
      grants.push(tools(ctx));
      return `answer: ${firstUserText(ctx)}`;
    },
  });
  const { id } = await execute(parent, 'job_run', { code: `
    const docs = await describeTool('agent_run');
    if (!docs.includes('no conversation to share') || docs.includes('inherit_context still applies'))
      throw Error('A program cannot share a conversation, even with a profile pin.');
    const task = ${JSON.stringify(task)};
    const first = await tools.agent_run({ ...task, notify: true });
    const second = await tools.agent_run({ ...task, notify: false, prompt: 'check' });
    return (await tools.wait({completionOf:[first.id,second.id]})).results;
  ` });
  const results = await read(parent, id);
  expect(results).toMatchObject([
    { state: 'completed', result: 'answer: review', inheritContext: false },
    { state: 'completed', result: 'answer: check', inheritContext: false },
  ]);
  const children = results.map((r: { id: string }) => ({
    sessionId: parent.sessionManager.getSessionId(), id: r.id, invocation: 1, parentId: id,
  }));
  expect(launched).toMatchObject(children);
  expect(ended).toHaveLength(2);
  for (const child of children) expect(ended).toContainEqual({ ...child, state: 'completed' });
  expect(inputs.sort()).toEqual(['check', 'review']);
  for (const names of grants) {
    expect(names).not.toContain('history');
    expect(names).not.toContain('agent_run');
  }
  expect(await execute(parent, 'processes').then(listing)).not.toContainEqual(expect.objectContaining({kind:'agent'}));
  const entries = parent.sessionManager.getBranch();
  expect(entries.filter(e => e.type === 'usage')).toMatchObject([{ kind: 'subagent' }, { kind: 'subagent' }]);
  expect(entries.filter(e => e.type === 'custom' && e.customType === 'subagents:record')).toHaveLength(0);
  expect(parent.messages.some(m => m.role === 'custom' && m.customType === 'bitter-pi:mail')).toBe(false);
  expect(parent.extensionRunner.hasHandlers('turn_end')).toBe(false);
});

it('releases a parked lead and its child notice when the owning program exits', async () => {
  const workspace = project(), eventBus = createEventBus();
  workspace.profile('lead', 'allowed_subagents: worker');
  workspace.profile('worker');
  const leadEnded = Promise.withResolvers<void>();
  const starts: unknown[] = [], ends: unknown[] = [];
  eventBus.on('bitter-pi:agents:start', e => { starts.push(e); });
  eventBus.on('bitter-pi:agents:end', e => { ends.push(e); leadEnded.resolve(); });
  const { parentSession: parent } = await runPrintMode({
    workspace, eventBus, extensionPaths: [jobs], codemode: true,
    respond(ctx) {
      if (!isSubagentContext(ctx)) return 'ready';
      if (firstUserText(ctx) === 'review') return leadEnded.promise.then(() => 'done');
      const [receipt] = toolResults(ctx);
      if (!receipt) return fauxToolCall('agent_run', { ...task, notify: true });
      // Leave the worker ID in the lead’s partial result so the program can collect it.
      return fauxAssistantMessage(JSON.parse(receipt).id, { stopReason: 'error', errorMessage: 'invalid request' });
    },
  });
  const { id } = await execute(parent, 'job_run', { code: `
    const lead = await tools.agent_run({ subagent_type: 'lead', prompt: 'lead', description: 'lead', notify: false });
    const result = async id => (await tools.wait({ completionOf: id })).results[0];
    const failed = await result(lead.id);
    const answer = await result(failed.result);
    return { failed, answer, parked: await result(lead.id) };
  ` });
  const result = await read(parent, id);
  expect(result).toMatchObject({ failed: { state: 'error', runningChildren: 1 }, answer: { result: 'done' }, parked: { pendingMessages: 1 } });
  const lead = { id: result.failed.id, parentId: id, invocation: 1 };
  const child = { id: result.answer.id, parentId: lead.id, invocation: 1, parentInvocation: 1 };
  expect(starts).toMatchObject([lead, child]);
  expect(ends).toMatchObject([{ ...lead, state: 'error' }, { ...child, state: 'completed' }]);
  const program = jobLine(eventBus, parent, id);
  expect(program.children?.size).toBe(0);
  expect(program.parent!.children?.has(program)).toBe(false);
  expect(await execute(parent, 'processes').then(listing)).not.toContainEqual(expect.objectContaining({ kind: 'agent' }));
});

it('keeps the settled creator’s delegation and depth through nested programs', async () => {
  const workspace = project({ maxSubagentDepth: 2 });
  writeFileSync(join(workspace.agentDir, 'settings.json'), JSON.stringify({ defaultTools: ['+codemode'] }));
  workspace.profile('lead', 'model: faux/creator\nthinking: low\ntools: ls\nallowed_subagents: worker\ndisallowed_tools: [stop, mcp__example__secret]', 'LEAD_POLICY');
  workspace.profile('worker', 'allowed_subagents: all\nprompt_mode: append');
  workspace.profile('other');
  const eventBus = createEventBus();
  let instructions = '', reasoning: string | undefined;
  let creatorDone = false, granted: string[] = [], workerRanAfterExit = false;
  const nested = `
    const task = ${JSON.stringify(task)};
    let denied;
    try { denied = await tools.agent_run({ ...task, subagent_type: 'other' }); }
    catch (e) { denied = String(e); }
    const worker=await tools.agent_run({...task,notify:false});
    const [answer] = (await tools.wait({completionOf:worker.id})).results;
    const {depth, maxDepth, slotLimit, freeSlots} = await tools.processes();
    return {denied,worker,depth,maxDepth,slotLimit,freeSlots,answer};
  `;
  const { parentSession: parent } = await runPrintMode({
    workspace, eventBus, extensionPaths: [jobs], codemode: true,
    respond(ctx, options) {
      if (!isSubagentContext(ctx)) return 'ready';
      if (firstUserText(ctx) === 'launch') {
        const [receipt] = toolResults(ctx, 'job_run');
        if (receipt) return receipt;
        return fauxToolCall('job_run', { timeoutSeconds: 10, code: `
          while (!JSON.stringify(await tools.ls({ path: '.' })).includes('release')) await tools.sleep({ seconds: .02 });
          return await tools.job_run({ code: ${JSON.stringify(nested)} });
        ` });
      }
      instructions = getCurrentSystemPrompt(ctx.messages);
      reasoning = options?.reasoning;
      workerRanAfterExit = creatorDone;
      granted = tools(ctx);
      return 'allowed worker';
    },
  });
  const lead = await runAgent(parent, { ...task, subagent_type: 'lead', prompt: 'launch', notify: false });
  expect(lead, JSON.stringify(lead)).toMatchObject({ state: 'completed' });
  creatorDone = true;
  writeFileSync(join(workspace.cwd, 'release'), 'go');
  const child = await read(parent, JSON.parse(lead.result).id);
  const answer = await read(parent, child.id);
  expect(answer).toMatchObject({ depth: 1, maxDepth: 2, slotLimit: 10, freeSlots: 10,
    worker: { depth: 2, maxDepth: 2, freeSlots: 9, slotLimit: 10, state: 'running' } });
  expect(JSON.stringify(answer.denied)).toContain('Nested agent not allowed: other');
  expect(answer.answer).toMatchObject({ state: 'completed', result: 'allowed worker', model: 'faux/creator' });
  expect(workerRanAfterExit).toBe(true);
  expect(instructions.match(/LEAD_POLICY/g)).toHaveLength(1);
  expect(instructions.match(/<active_agent .*?\/>/g)).toEqual(['<active_agent name="worker"/>']);
  expect(instructions).not.toContain('Delegate work with the agent_run');
  expect(reasoning).toBe('low');
  expect(granted).toContain('job_run');
  expect(granted).not.toContain('agent_run');
  const outer = jobLine(eventBus, parent, JSON.parse(lead.result).id);
  expect(jobLine(eventBus, parent, child.id).parent).toBe(outer);
  expect(outer.parent).toMatchObject({ depth: 1, allowedSubagents: ['worker'], excludeTools: ['stop', 'mcp__example__secret'] });
});

it.each(['return', 'throw', 'stop agent', 'stop job', 'nested', 'late'])('%s: stops a program’s outstanding agent, propagating only explicit stops to its job', async end => {
  const workspace = project({ maxConcurrent: 3 });
  writeFileSync(join(workspace.agentDir, 'settings.json'), JSON.stringify({ defaultTools: ['+codemode'] }));
  workspace.profile('worker', 'tools: ls\nallowed_subagents: worker');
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
        return fauxToolCall('agent_run', { ...task, prompt: 'grandchild', notify: end === 'late' });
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
    const task = { ...${JSON.stringify(task)}, notify: true };
    const live = await tools.agent_run(task);
    const next = await tools.agent_run({ ...task, prompt: 'collect' });
    const [answer]=(await tools.wait({completionOf:next.id})).results;
    if (answer.result !== 'collected') throw Error('missing sibling answer');
    ${end === 'throw' ? "throw Error('program rejected');" : ''}
    ${end === 'stop agent' ? 'await tools.stop({id:live.id});return (await tools.wait({completionOf:live.id})).results[0];' : ''}
    ${end === 'stop job' ? 'await tools.sleep({ seconds: 30 });' : ''}
    return { answer: answer.result, status: (await tools.wait({completionOf:live.id,timeout_ms:0})).results[0].state };
  ` });
  if (end === 'stop job') {
    await started.promise;
    expect(await execute(parent, 'stop', { id })).toMatchObject({id});
    expect(await collect(parent,id,10000)).toMatchObject({ state: 'finished', reason: 'cancelled' });
  } else if (end === 'throw') {
    expect(await collect(parent,id,10000)).toMatchObject({
      state: 'finished', reason: 'script_error', output: expect.stringContaining('program rejected'),
    });
  } else {
    expect(await read(parent, id)).toMatchObject(end === 'stop agent' ? { state:'stopped' } : { answer: 'collected', status: 'running' });
  }
  expect(aborted).toBe(true);
  expect(await execute(parent, 'processes').then(listing)).not.toContainEqual(expect.objectContaining({kind:'agent'}));
  if (end === 'stop job' || end === 'stop agent') {
    expect(await collect(parent,descendant,10000)).toMatchObject({ state: 'finished', reason: 'cancelled' });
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
    // An explicit wait for a request behind the delegate proves the queue drained during shutdown.
    await runAgent(parent, { ...task, prompt: 'probe', notify: false });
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
  const holder = runAgent(parent, { ...task, prompt: 'holder', notify: false });
  try {
    const { id } = await execute(parent, 'job_run', { code: `
      const queued = await tools.agent_run({ ...${JSON.stringify(task)}, notify: true });
      const state=(await tools.wait({completionOf:queued.id,timeout_ms:0})).results[0].state;
      if (state !== 'queued') throw Error('Expected a queued child');
      ${end === 'throw' ? "throw Error('queued then failed');" : 'return state;'}
    ` });
    expect(await collect(parent,id,10000)).toMatchObject({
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
      if (firstUserText(ctx) === 'lead' && !toolResults(ctx).length) return fauxToolCall('agent_run', { ...task, notify: false });
      return 'done';
    },
  });
  await runAgent(parent, { ...task, subagent_type: 'ordinary', notify: false });
  const { id } = await execute(parent, 'job_run', { code: `const job=await tools.agent_run({
    ...${JSON.stringify(task)}, subagent_type: 'lead', prompt: 'lead', notify: false
  });return (await tools.wait({completionOf:job.id})).results[0];` });
  expect(await read(parent, id)).toMatchObject({ state: 'completed' });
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
    await tools.agent_run({ ...${JSON.stringify(task)}, notify: true });
    await tools.sleep({ seconds: 30 });
  ` });
  try {
    await entered.promise;
    await execute(parent, 'stop', { id });
    expect(await collect(parent,id,10000)).toMatchObject({
      state: 'finished', reason: 'cleanup_error', error: expect.stringContaining('still cleaning up'),
    });
    expect(events).toEqual(['shutdown:subagent-worker', 'dispose:subagent-worker']);
  } finally { release.resolve('discarded'); }
});

it('queues root launches at capacity, keeps sibling results private and drains queued work on program exit', async () => {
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
    const task = { ...${JSON.stringify(task)}, notify: true };
    const live = await tools.agent_run(task);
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
    const id=${JSON.stringify(agent_id)};
    const queued = await tools.agent_run({ ...${JSON.stringify(task)}, prompt: 'queued', notify: true });
    const answer={status:(await tools.wait({completionOf:queued.id,timeout_ms:0})).results[0].state};
    for (const name of ['wait','stop']) {
      try { answer[name] = await tools[name](name==='wait'?{completionOf:id,timeout_ms:0}:{id}); } catch (e) { answer[name] = String(e); }
    }
    return answer;
  ` });
  const answer = await read(parent, other.id);
  expect(answer.status).toBe('queued');
  for (const name of ['wait','stop']) expect(JSON.stringify(answer[name])).toContain('uncontrolled');
  await expect(collect(parent,agent_id,0)).rejects.toThrow('uncontrolled');
  await execute(parent, 'stop', { id });
  expect(await collect(parent,id,10000)).toMatchObject({ state: 'finished', reason: 'cancelled' });
  expect(await runAgent(parent, { ...task, prompt: 'after', notify: false })).toMatchObject({ result: 'free slot' });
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
      if (!receipt) return fauxToolCall('job_run', { code: `return await tools.agent_run(${JSON.stringify(task)})` });
      const [read] = toolResults(ctx, 'wait');
      return read ?? fauxToolCall('wait', {completionOf:JSON.parse(receipt).id,timeout_ms:5000});
    },
  });
  const lead = await runAgent(parent, { ...task, subagent_type: 'lead', notify: false });
  expect(lead.result).toContain('0 of 1 shared slots free. Nested launches do not queue. No agent started.');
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
    await runAgent(parent, { ...task, prompt: 'ordinary', notify: false });
    const { id } = await execute(parent, 'job_run', { timeoutSeconds: 10, code: `
      const task = { ...${JSON.stringify(task)}, notify: true };
      await tools.agent_run(task);
      const queued = await tools.agent_run({ ...task, prompt: 'queued' });
      const state=(await tools.wait({completionOf:queued.id,timeout_ms:0})).results[0].state;
      if (state !== 'queued') throw Error('Expected a queued child');
      await tools.slow({});
    ` });
    const [signal] = await Promise.all([entered.promise, slow.promise]);
    await parent.prompt('Root settles with only program-owned agents active.');
    expect(parent.extensionRunner.hasHandlers('turn_end')).toBe(false);
    expect(await execute(parent, 'stop', { id })).toMatchObject({id});
    expect(signal.aborted).toBe(true);
    release.resolve();
    expect(await collect(parent,id,10000)).toMatchObject({ reason: 'cancelled' });
    expect(requests).toEqual(['review']);
  } finally { release.resolve(); vi.unstubAllGlobals(); }
});

it('keeps program owners separate on a shared bus and cancels queued work through a nested job', async () => {
  const workspace = project({ maxConcurrent: 1 });
  workspace.profile('worker');
  const eventBus = createEventBus();
  const options = { workspace, eventBus, extensionPaths: [jobs], codemode: true };
  const held = Promise.withResolvers<string>();
  const requests: string[] = [];
  const { parentSession: parent } = await runPrintMode({ ...options, respond(ctx) {
    if (!isSubagentContext(ctx)) return 'ready';
    requests.push(firstUserText(ctx));
    return held.promise;
  } });
  const { parentSession: other } = await runPrintMode({ ...options, respond: () => 'other answer' });
  const first = runAgent(parent, { ...task, prompt: 'first', notify: false });
  try {
    const launch = `const child = await tools.agent_run(${JSON.stringify(task)});`;
    const nested = `${launch}
      await tools.send({to: '${parent.sessionManager.getSessionId()}', input: JSON.stringify(child)});
      await tools.sleep({ seconds: 30 });`;
    const { id } = await execute(parent, 'job_run', { code: `
      const job = await tools.job_run({ code: ${JSON.stringify(nested)} });
      await tools.wait({ completionOf: job.id });` });
    const { message } = await execute(parent, 'wait', { timeout_ms: 10000 });
    expect(JSON.parse(message.input)).toMatchObject({ invocation: 1, state: 'queued', depth: 1, slotLimit: 1, freeSlots: 0, maxDepth: null });
    const independent = await execute(other, 'job_run', { code: `${launch}
      return (await tools.wait({ completionOf: child.id })).results[0];` });
    expect(await read(other, independent.id)).toMatchObject({ result: 'other answer' });
    await execute(parent, 'stop', { id });
    held.resolve('released');
    await first;
    for (const job of [id, message.from]) expect(await collect(parent, job, 10000)).toMatchObject({ reason: 'cancelled' });
    expect(requests).toEqual(['first']);
  } finally { held.resolve('cleanup'); }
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
    const run=async (subagent_type,model)=>{
      const a=await tools.agent_run({...${JSON.stringify(task)},subagent_type,model,notify:false});
      return (await tools.wait({completionOf:a.id})).results[0];
    };
    const chosen = await run('worker', 'faux/creator');
    const pinned = await run('pinned', 'faux/faux-1');
    const allowed = await run('restricted', 'faux/creator');
    let denied;
    try { denied = await run('restricted', 'faux/faux-1'); } catch (e) { denied = String(e); }
    return { chosen, pinned, allowed, denied };
  ` });
  const result = await read(parent, id);
  for (const key of ['chosen', 'pinned', 'allowed']) {
    expect(result[key]).toMatchObject({ state: 'completed', model: 'faux/creator' });
  }
  expect(JSON.stringify(result.denied)).toContain('Model not allowed');
});
