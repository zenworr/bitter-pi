import { setTimeout as sleep } from 'node:timers/promises';
import { contentText, fauxToolCall, type Context } from '@earendil-works/pi-ai';
import { SessionManager } from '@earendil-works/pi-coding-agent';
import { expect, it, vi } from 'vitest';
import {
  agentCall, execute, firstUserText, poll, project, relay, receiptId, runPrintMode, toolResults, tools,
  listing,
} from './helpers/print-mode-runner.ts';

const nested = ['agent_run', 'history'];
const shared = ['processes', 'send', 'wait'];

function spawn(type: string, prompt: string, notify = false) {
  return agentCall({ subagent_type: type, description: prompt, prompt, notify });
}

// Pi projects custom messages as user text for providers. The first is the original task.
function completions(ctx: Context) {
  return ctx.messages.flatMap(m => m.role === 'user' ? [contentText(m.content)] : []).slice(1)
    .filter(body => body.startsWith('{')).flatMap(body => body.split('\n').map(line => JSON.parse(line)));
}

it('does not inject nested orchestration tools into a custom agent by default', async () => {
  const workspace = project();
  workspace.profile('plain');
  let offered: string[] | undefined;
  const run = await runPrintMode({
    workspace,
    respond(ctx) {
      if (firstUserText(ctx) === 'plain-child') {
        offered = tools(ctx);
        return 'PLAIN_CHILD_RESULT';
      }
      return relay(ctx, spawn('plain', 'plain-child'));
    },
  });
  expect(run.responseText).toContain('PLAIN_CHILD_RESULT');
  expect(offered).toEqual(expect.arrayContaining(shared));
  expect(offered?.filter(name => nested.includes(name))).toEqual([]);
});

it('gives general-purpose nested tools when no custom profiles exist', async () => {
  let offered: string[] = [];
  const run = await runPrintMode({
    respond(ctx) {
      if (firstUserText(ctx) !== 'gp-child') return relay(ctx, spawn('general-purpose', 'gp-child'));
      offered = tools(ctx);
      return 'gp-child done';
    },
  });
  expect(run.responseText).toContain('gp-child done');
  expect(offered).toEqual(expect.arrayContaining(nested));
});

it('replaces general-purpose with an authored inspector without granting nested tools', async () => {
  const workspace = project();
  workspace.profile('inspector', 'tools: read, grep, find, ls', 'Inspect files without making changes.');
  let offered: string[] = [];
  const run = await runPrintMode({
    workspace,
    respond(ctx) {
      const task = firstUserText(ctx);
      if (task === 'gp-child') return 'UNEXPECTED_GP';
      if (task === 'inspect-child') {
        offered = tools(ctx);
        return 'inspect-child done';
      }
      const results = toolResults(ctx);
      if (!results.length) return spawn('general-purpose', 'gp-child');
      return results[1] ? toolResults(ctx, 'wait')[0] ?? poll(results[1]) : spawn('inspector', 'inspect-child');
    },
  });
  expect(run.results[0]).toMatch(/unknown.*general-purpose/i);
  expect(run.responseText).toContain('inspect-child done');
  expect(offered).toContain('read');
  expect(offered.filter(name => nested.includes(name))).toEqual([]);
});

it.each([undefined, 2])('allows a third level unless explicitly limited (maxSubagentDepth: %s)', async maxSubagentDepth => {
  const workspace = project({ maxSubagentDepth });
  workspace.profile('level_one', 'allowed_subagents: level_two');
  workspace.profile('level_two', 'allowed_subagents: level_three');
  workspace.profile('level_three');
  const observed = new Map<string, string[]>();
  const run = await runPrintMode({
    workspace,
    respond(ctx) {
      const task = firstUserText(ctx);
      observed.set(task, tools(ctx));
      if (task === 'three') return 'THIRD_LEVEL';
      if (task === 'two') return tools(ctx).includes('agent_run') ? relay(ctx, spawn('level_three', 'three')) : 'AT_CAP';
      return relay(ctx, task === 'one' ? spawn('level_two', 'two') : spawn('level_one', 'one'));
    },
  });
  expect(run.responseText).toContain(maxSubagentDepth ? 'AT_CAP' : 'THIRD_LEVEL');
  expect(observed.get('one')).toEqual(expect.arrayContaining(nested));
  expect(observed.get('two')?.filter(name => nested.includes(name)).sort()).toEqual(maxSubagentDepth ? [] : nested);
  expect(observed.has('three')).toBe(maxSubagentDepth === undefined);
});

it('holds a background child through its own quiet delegation and retrieves it by ID', async () => {
  const workspace = project();
  workspace.profile('delegator', 'allowed_subagents: worker');
  workspace.profile('worker');
  const calls: string[] = [];
  const run = await runPrintMode({
    workspace,
    async respond(ctx) {
      const task = firstUserText(ctx);
      calls.push(task);
      if (task === 'nested work') {
        await sleep(50);
        return 'BACKGROUND_NESTED_RESULT';
      }
      const [result] = toolResults(ctx);
      if (task === 'delegate') return relay(ctx, spawn('worker', 'nested work'));
      if (!result) return spawn('delegator', 'delegate', true);
      return toolResults(ctx, 'wait')[0] ?? poll(result);
    },
  });
  expect(run.responseText).toContain('BACKGROUND_NESTED_RESULT');
  expect(calls.filter(task => task === 'delegate')).toHaveLength(3);
  expect(calls.filter(task => task === 'nested work')).toHaveLength(1);
  expect(toolResults(run.parentSession, 'wait')[0]).toContain('BACKGROUND_NESTED_RESULT');
});

it('keeps a child open for both background grandchildren and returns its revised answer', async () => {
  const workspace = project();
  workspace.profile('fan_out', 'allowed_subagents: worker');
  workspace.profile('worker');
  const workers: string[] = [];
  const run = await runPrintMode({
    workspace,
    async respond(ctx) {
      const task = firstUserText(ctx);
      if (task === 'worker-a' || task === 'worker-b') {
        workers.push(task);
        await sleep(50);
        return task === 'worker-a' ? 'NUMBER_A_17' : 'NUMBER_B_42';
      }
      if (task === 'fan out') {
        if (!toolResults(ctx).length) return [spawn('worker', 'worker-a', true), spawn('worker', 'worker-b', true)];
        const seen = completions(ctx).map(row => row.completion.result);
        return seen.includes('NUMBER_A_17') && seen.includes('NUMBER_B_42')
          ? 'FAN_OUT_FINAL NUMBER_A_17 NUMBER_B_42'
          : 'FAN_OUT_STARTED both running';
      }
      return relay(ctx, spawn('fan_out', 'fan out'));
    },
  });
  expect(run.responseText).toContain('FAN_OUT_FINAL NUMBER_A_17 NUMBER_B_42');
  expect(workers.sort()).toEqual(['worker-a', 'worker-b']);
});

it('delivers only the unread nested result, in one drain turn', async () => {
  const workspace = project();
  workspace.profile('collector', 'allowed_subagents: worker');
  workspace.profile('worker');
  const drains: unknown[] = [];
  let fetched: string | undefined;
  let unreadId: string | undefined;
  const run = await runPrintMode({
    workspace,
    async respond(ctx) {
      const task = firstUserText(ctx);
      if (task === 'worker-read') return 'READ_RESULT_5';
      if (task === 'worker-unread') {
        await sleep(50);
        return 'UNREAD_RESULT_9';
      }
      const [receipt] = toolResults(ctx);
      if (task !== 'collect') return relay(ctx, spawn('collector', 'collect'));
      if (!receipt) return [spawn('worker', 'worker-read', true), spawn('worker', 'worker-unread', true)];
      [fetched] = toolResults(ctx, 'wait');
      if (!fetched) return poll(receipt);
      const rows = completions(ctx);
      if (!rows.length) return 'COLLECTOR_DONE_EARLY';
      unreadId = receiptId(toolResults(ctx)[1]);
      drains.push(...rows);
      return 'COLLECTOR_FINAL';
    },
  });
  expect(fetched).toContain('READ_RESULT_5');
  expect(run.responseText).toContain('COLLECTOR_FINAL');
  expect(drains).toMatchObject([{ from: unreadId, completion:{state:'completed',result:'UNREAD_RESULT_9'} }]);
  expect(JSON.stringify(drains)).not.toContain('READ_RESULT_5');
});

it('delivers an oversized nested completion once and leaves its full result unread for wait:any', async () => {
  const workspace = project();
  workspace.profile('collector', 'allowed_subagents: worker');
  workspace.profile('worker');
  const answer = 'BEGIN_' + 'x'.repeat(4096) + '_END';
  let id: string | undefined;
  const run = await runPrintMode({
    workspace, sessionManager: SessionManager.create(workspace.cwd, workspace.sessionDir),
    respond(ctx) {
      const task = firstUserText(ctx);
      if (task === 'long report') return answer;
      const [receipt] = toolResults(ctx);
      if (task !== 'collect') return relay(ctx, spawn('collector', 'collect'));
      if (!receipt) return spawn('worker', 'long report', true);
      id = receiptId(receipt);
      const [notice] = completions(ctx);
      if (!notice) return 'Waiting for the report.';
      const [fetched] = toolResults(ctx, 'wait');
      if (!fetched) return fauxToolCall('wait', { completionOf: notice.from, mode: 'any' });
      return fetched.includes(answer) ? 'FULL_REPORT_RECEIVED' : 'Missing report';
    },
  });
  expect(run.responseText).toContain('FULL_REPORT_RECEIVED');
  // Check provenance before the SDK converts custom messages for the model.
  const record = run.parentSession.sessionManager.getBranch().findLast(e =>
    e.type === 'custom' && e.customType === 'subagents:record');
  if (record?.type !== 'custom') throw Error('Missing collector checkpoint');
  const branch = SessionManager.open((record.data as { sessionFile: string }).sessionFile).getBranch();
  expect(branch.filter(e => e.type === 'message' && e.message.role === 'user')).toHaveLength(1);
  const notices = branch.flatMap(e => e.type === 'custom_message' && e.customType === 'bitter-pi:mail'
    ? [JSON.parse(String(e.content))] : []);
  expect(notices).toEqual([{from:id,invocation:1,timestamp:expect.any(Number),completion:{name:'worker',state:'completed',truncated:true}}]);
});

it('allows mail but denies collection by a sibling while the nested agent and its owner are still running', async () => {
  const workspace = project();
  workspace.profile('owner', 'allowed_subagents: owned_child');
  workspace.profile('probe', 'allowed_subagents: all');
  workspace.profile('owned_child');
  let childRunning = false;
  let nestedId = '';
  let get: string | undefined;
  let steer: string | undefined;
  let release!: () => void;
  const blocked = new Promise<void>(resolve => { release = resolve; });
  try {
    const run = await runPrintMode({
      workspace,
      async respond(ctx) {
        const task = firstUserText(ctx);
        const receipts = toolResults(ctx);
        if (task === 'owned-child') {
          childRunning = true;
          await blocked;
          return 'OWNED_NESTED_RESULT';
        }
        if (task === 'owner-child') {
          if (!receipts.length) return spawn('owned_child', 'owned-child', true);
          nestedId = receiptId(receipts[0]);
          await blocked;
          return 'OWNER_NESTED_ID:' + nestedId;
        }
        const [result] = toolResults(ctx, 'wait');
        if (task === 'probe-child') {
          await vi.waitFor(() => expect(childRunning && nestedId).toBeTruthy(), { timeout: 5000 });
          if (!result) return fauxToolCall('wait', { completionOf: nestedId, timeout_ms:0 });
          get = result;
          [steer] = toolResults(ctx, 'send');
          if (!steer) return fauxToolCall('send', { to:nestedId, input:'foreign guidance' });
          return 'OWNERSHIP_PROBE_DONE';
        }
        if (!receipts.length) return spawn('owner', 'owner-child', true);
        if (receipts.length === 1) return spawn('probe', 'probe-child', true);
        if (!result) return poll(receipts[1]);
        release();
        return result;
      },
    });
    expect(childRunning).toBe(true);
    expect(listing(await execute(run.parentSession, 'processes')).filter(r=>r.kind==='agent').sort((a, b) => a.type.localeCompare(b.type))).toMatchObject([
      { type: 'owner', state: 'completed' }, { type: 'probe', state: 'completed' },
    ]);
    expect(run.responseText).toContain('OWNERSHIP_PROBE_DONE');
    expect(get).toMatch(/uncontrolled/i);
    expect(JSON.parse(steer!)).toEqual({id:nestedId, timestamp:expect.any(Number)});
    expect(get).not.toContain('OWNED_NESTED_RESULT');

  } finally {
    release();
  }
});
