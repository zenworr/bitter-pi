import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { contentText, fauxToolCall } from '@earendil-works/pi-ai';
import { createEventBus, type ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { afterEach, expect, it, onTestFinished, vi } from 'vitest';
import {
  agentCall, delegate, start, runAgent, listing, collect, poll, execute, firstUserText, isSubagentContext, project, runPrintMode, toolResults, tools,
} from './helpers/print-mode-runner.ts';

const jobs = fileURLToPath(new URL('../../extensions/jobs.ts', import.meta.url));
const launch = () => agentCall({
  name: 'job-owner', description: 'job owner', prompt: 'Run the job.', notify:false,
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

it.each([
  { source: 'CLI', args: ['--exclude-tools', 'job_*'], defaultTools: ['-write'] },
  { source: 'settings', args: [], defaultTools: ['-write', '-job_run', '-job_read', '-agent_history', '-agent_steer'] },
])('matches only current tool names in a child’s $source exclusions', async ({ args, defaultTools }) => {
  const workspace = project();
  writeFileSync(join(workspace.agentDir, 'settings.json'), JSON.stringify({ defaultTools }));
  const argv = process.argv;
  onTestFinished(() => { process.argv = argv; });
  process.argv = [process.execPath, 'pi', ...args];
  let active: string[] = [];
  await runPrintMode({ workspace, extensionPaths: [jobs], respond: delegate(launch(), ctx => {
    active = tools(ctx);
    return 'done';
  }) });
  expect(active).toEqual(expect.arrayContaining(['agent_run', 'history', 'processes', 'send', 'wait', 'stop']));
  expect(active).not.toContain('write');
  expect(active).not.toContain('job_run');
});

// These cases launch real Bash process groups, unavailable on native Windows.
const posix = it.skipIf(process.platform === 'win32');
posix('An unclaimed exit notice reaches the next child request inside the tool loop exactly once', async () => {
  const events: string[] = [];
  let status: unknown;
  let evidence = '';
  const workspace = fixture(pi => {
    pi.on('tool_call', async e => {
      if(e.toolName!=='processes')return;
      writeFileSync(join(workspace.cwd, 'release'), 'ok');
      await vi.waitFor(()=>expect(existsSync(join(workspace.cwd,'finished'))).toBe(true));
      await new Promise(resolve=>setTimeout(resolve,80));
    });
    pi.on('tool_result', e => {
      if(e.toolName==='processes') status=listing(JSON.parse(contentText(e.content))).find(r=>r.kind==='bash');
    });
    pi.on('agent_end', () => { events.push('end'); });
    pi.on('agent_settled', () => { events.push('settled'); });
  });
  const run = await runPrintMode({
    workspace, extensionPaths: [jobs],
    respond: delegate(launch(), ctx => {
      const [receipt] = toolResults(ctx, 'job_run');
      if (!receipt) return fauxToolCall('job_run', {
        command: 'until test -f release; do sleep .02; done; printf "proof-%s" 547; touch finished', notify: true, timeoutSeconds: 15,
      });
      const result = ctx.messages.findIndex(m => m.role === 'toolResult' && m.toolName === 'processes');
      if (result === -1) return fauxToolCall('processes', {});
      evidence = ctx.messages.slice(result + 1).flatMap(m => m.role === 'user' ? [contentText(m.content)] : []).join('\n');
      const count = evidence.match(/proof-547/g)?.length ?? 0;
      events.push(`evidence: ${count}`);
      return count ? 'Child saw proof-547' : 'Missing evidence';
    }),
  });
  expect(status).toMatchObject({ state: 'finished', notice:'pending', exitCode: 0 });
  expect(status).not.toHaveProperty('output');
  expect(events).toEqual(['evidence: 1', 'end', 'settled']);
  expect(JSON.parse(evidence).completion.output).toBe('proof-547');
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
          notify: true, timeoutSeconds: 10,
        });
        id = JSON.parse(toolResults(ctx, 'job_run')[0]).id;
        return 'Returning before the job exits.';
      }
      if (!toolResults(ctx).length) return launch();
      if (!toolResults(ctx,'wait').length) return poll(toolResults(ctx)[0]);
      if (!toolResults(ctx, 'bash').length) {
        writeFileSync(join(workspace.cwd, 'release'), 'ok');
        return fauxToolCall('bash',{command:'sleep 0.3'});
      }
      return JSON.stringify(ctx.messages).includes('proof-831') ? 'Root saw proof-831' : 'Missing evidence';
    },
  });
  expect(requests).toBe(2);
  expect(run.waited[0]).toContain('Returning before the job exits.');
  expect(run.responseText).toBe('Root saw proof-831');
  const notices = run.parentSession.messages.filter(m => m.role === 'custom' && m.customType === 'bitter-pi:mail');
  expect(notices).toHaveLength(1);
  const evidence = JSON.parse(String(notices[0].content)).completion;
  expect(evidence).toMatchObject({ id, reason: 'exit', exitCode: 23, output: 'proof-831' });
  expect(readFileSync(evidence.outputFile, 'utf8')).toBe('proof-831');
  await run.dispose();
  expect(existsSync(evidence.outputFile)).toBe(false);
});

posix('a job counts toward main-session warming only once its caller has left', async () => {
  const started = Promise.withResolvers<string>();
  const finish = Promise.withResolvers<string>();
  const { parentSession: parent } = await runPrintMode({
    extensionPaths: [jobs],
    respond(ctx) {
      if (!isSubagentContext(ctx)) return 'ready';
      const [receipt] = toolResults(ctx, 'job_run');
      if (!receipt) return fauxToolCall('job_run', { command: 'exec sleep 30', notify: true });
      started.resolve(JSON.parse(receipt).id);
      return finish.promise;
    },
  });
  const decision = () => parent.extensionRunner.emitCacheWarmingDecision({
    type: 'cache_warming_decision', continuationProbability: 0.15, missCost: 0.1, warmCost: 0.01, action: 'stop',
  });
  const child = await start(parent, launch().arguments);
  const job = await started.promise;
  try { expect(await decision()).toBe('stop'); }
  finally { finish.resolve('done'); }
  await collect(parent, child.id);
  expect(await decision()).toBe('warm');
  await execute(parent, 'stop', { id: job });
  expect(await decision()).toBe('stop');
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
      if (++turns % 2) return fauxToolCall('job_run', { command: 'exec sleep 30', notify: true });
      ids.push(JSON.parse(toolResults(ctx, 'job_run').at(-1)!).id);
      if (ids.length === 1) return 'launched';
      started.resolve();
      await new Promise(resolve => options!.signal!.addEventListener('abort', resolve, { once: true }));
      return 'discarded';
    },
  });
  const parent = run.parentSession;
  const first=await runAgent(parent, launch().arguments);
  expect(first).toMatchObject({result:'launched',invocation:1});
  const second=await start(parent,{resume:first.id,description:'continue',prompt:'more'});
  expect(second).toMatchObject({id:first.id,invocation:2});
  await started.promise;
  const rows=listing(await execute(parent,'processes')).filter(r=>r.kind==='bash');
  for (const [i,id] of ids.entries()) expect(rows.find(r=>r.id===id)).toMatchObject({parentId:first.id,parentInvocation:i+1});
  await execute(parent,'stop',{id:first.id});
  expect(await collect(parent,ids[1])).toMatchObject({state:'finished',notice:'off',reason:'cancelled'});
  expect(await collect(parent,ids[0],0)).toMatchObject({state:'running',notice:'enabled'});
  await run.dispose();
});

it('never starts a separate root when a child discovers Agents and Jobs by itself', async () => {
  const workspace = project();
  workspace.extensions(jobs, fileURLToPath(new URL('../../extensions/agents.ts', import.meta.url)));
  workspace.profile('solo');
  let names: string[] = [];
  await runPrintMode({
    workspace,
    respond: delegate(agentCall({ subagent_type: 'solo', prompt: 'inventory', description: 'inventory', notify:false }), ctx => {
      names = tools(ctx);
      return 'done';
    }),
  });
  expect(names).toContain('read');
  expect(names).not.toContain('agent_run');
  expect(names).not.toContain('job_run');
});

it.each([false, true])('never starts queued inference on a different branch (queued resume: %s)', async resume => {
  const workspace = project({ maxConcurrent: 1, rememberAgents: false });
  writeFileSync(join(workspace.agentDir, 'settings.json'), JSON.stringify({ defaultTools: ['+codemode'] }));
  const held = Promise.withResolvers<string>();
  const attempts: string[] = [];
  const eventBus = createEventBus();
  let warm = resume, dispatch = true;
  const { parentSession: parent } = await runPrintMode({
    workspace, eventBus, extensionPaths: [jobs],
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
  const args=launch().arguments;
  const originalAgent=resume ? await runAgent(parent,args) : undefined;
  const first=await start(parent,{...args,name:'hold',prompt:'hold'});
  const queued=await start(parent,originalAgent ? {resume:originalAgent.id,description:'continue',prompt:'continue'} :args);
  const original=tree.getLeafId()!;
  try {
    expect(await collect(parent,queued.id,0)).toMatchObject({state:'queued'});
    await parent.navigateTree(other);
  } finally { held.resolve('released'); }
  expect(tree.getBranch().filter(e=>e.type==='usage')).toEqual([]);
  await vi.waitFor(() => {
    let status;
    eventBus.emit('bitter-pi:agents:status', (value: unknown) => { status = value; });
    expect(status).toEqual({ busy: false, running: false });
  });
  expect(attempts).toEqual([]);
  expect(await execute(parent,'processes')).toMatchObject({count:1});
  await parent.navigateTree(original);
  expect(await collect(parent,first.id)).toMatchObject({result:'released'});
  expect(await collect(parent,queued.id)).toMatchObject({state:'stopped',invocation:resume ? 2 : 1});
  const resumed=await runAgent(parent,resume?{resume:queued.id,description:'retry',prompt:'retry'}:args);
  expect(resumed).toMatchObject({state:'completed'});
  const {id}=JSON.parse(resumed.result);
  expect(await collect(parent,id)).toMatchObject({reason:'completed',output:expect.stringContaining('proof')});
});

posix('a subagent’s jobs report to the root bus with the resumed invocation that launched them', async () => {
  const eventBus = createEventBus();
  const events: { phase: string; data: any }[] = [];
  for (const phase of ['agents:start', 'agents:end', 'jobs:start', 'jobs:end'])
    eventBus.on(`bitter-pi:${phase}`, data => { events.push({ phase, data }); });
  const { parentSession: parent } = await runPrintMode({ eventBus, extensionPaths: [jobs], respond(ctx) {
    if (!isSubagentContext(ctx)) return 'parent';
    const last = ctx.messages.at(-1)!;
    if (last.role !== 'toolResult') return fauxToolCall('job_run', { command: 'exit 3' });
    return last.toolName === 'job_run' ? poll(contentText(last.content)) : 'done';
  } });
  const sessionId = parent.sessionManager.getSessionId();
  const task = { prompt: 'work', description: 'work' };
  const { id } = await start(parent, { ...task, subagent_type: 'general-purpose' });
  expect(await collect(parent, id)).toMatchObject({ state: 'completed' });
  await start(parent, { ...task, resume: id });
  expect(await collect(parent, id)).toMatchObject({ state: 'completed' });
  for (const [i, invocation] of [1, 2].entries()) {
    const run = events.slice(i * 4, i * 4 + 4);
    expect(run.map(e => e.phase)).toEqual(['agents:start', 'jobs:start', 'jobs:end', 'agents:end']);
    const job = { sessionId, id: run[1].data.id, kind: 'bash', parentId: id, parentInvocation: invocation };
    expect(run[1].data).toStrictEqual(job);
    expect(run[2].data).toStrictEqual({ ...job, reason: 'exit', exitCode: 3, signal: null });
  }
  expect(events).toHaveLength(8);
});

it('waits for the child response when queued input replaces a second compact continuation', async () => {
  const workspace = project();
  const hook = join(workspace.agentDir, 'cut.mjs');
  writeFileSync(hook, `export default pi => {
    let cuts = 0;
    pi.on('session_before_compact', ({ preparation: { firstKeptEntryId, tokensBefore } }) => ({
      compaction: { summary: 'Synthetic summary', firstKeptEntryId, tokensBefore },
    }));
    pi.on('session_compact', () => { if (++cuts === 2) pi.sendUserMessage('Correct the answer'); });
  }`);

  writeFileSync(join(workspace.agentDir, 'settings.json'), JSON.stringify({
    extensions: [fileURLToPath(new URL('../../extensions/session.ts', import.meta.url)), hook], compaction: { keepRecentTokens: 1 },
  }));
  let turns = 0, last = '';
  const { parentSession } = await runPrintMode({ workspace, async respond(ctx) {
    if (!isSubagentContext(ctx)) return 'ready';
    if (++turns <= 2) return fauxToolCall('compact', {});
    last = JSON.stringify(ctx.messages.at(-1));
    await new Promise(resolve => setImmediate(resolve));
    return 'corrected';
  } });
  const answer = await runAgent(parentSession, { subagent_type: 'general-purpose', prompt: 'first', description: 'test' });
  expect(answer).toMatchObject({ state: 'completed', result: 'corrected' });
  expect(turns).toBe(3);
  expect(last).toContain('Correct the answer');
});
