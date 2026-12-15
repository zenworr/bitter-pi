import { setTimeout as sleep } from 'node:timers/promises';
import { contentText, fauxToolCall, type Context } from '@earendil-works/pi-ai';
import { SessionManager } from '@earendil-works/pi-coding-agent';
import { expect, it, vi } from 'vitest';
import {
  agentCall, firstUserText, poll, project, receiptId, runPrintMode, toolResults, tools,
} from './helpers/print-mode-runner.ts';

const nested = ['Agent', 'get_subagent_result', 'steer_subagent', 'stop_subagent', 'subagent_history_file'];

function spawn(type: string, prompt: string, background = false) {
  return agentCall({ subagent_type: type, description: prompt, prompt, run_in_background: background });
}

// Pi projects custom messages as user text for providers. The first is the original task.
function completions(ctx: Context) {
  return ctx.messages.flatMap(m => m.role === 'user' ? [contentText(m.content)] : []).slice(1)
    .flatMap(body => body.split('\n').map(line => JSON.parse(line)));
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
      return toolResults(ctx)[0] ?? spawn('plain', 'plain-child');
    },
  });
  expect(run.responseText).toContain('PLAIN_CHILD_RESULT');
  expect(offered?.filter(name => nested.includes(name))).toEqual([]);
});

it('gives general-purpose the nested tools but an authored inspector none', async () => {
  const workspace = project();
  workspace.profile('inspector', 'tools: read, grep, find, ls', 'Inspect files without making changes.');
  const observed = new Map<string, string[]>();
  const run = await runPrintMode({
    workspace,
    respond(ctx) {
      const task = firstUserText(ctx);
      if (task === 'gp-child' || task === 'inspect-child') {
        observed.set(task, tools(ctx));
        return task + ' done';
      }
      const results = toolResults(ctx);
      if (!results.length) return spawn('general-purpose', 'gp-child');
      if (results.length === 1) return spawn('inspector', 'inspect-child');
      return 'both done';
    },
  });
  expect(run.responseText).toContain('both done');
  expect(observed.get('gp-child')).toEqual(expect.arrayContaining(nested));
  expect(observed.get('inspect-child')).toContain('read');
  expect(observed.get('inspect-child')?.filter(name => nested.includes(name))).toEqual([]);
});

it('strips all nested tools at the default depth cap, even with an allowlist', async () => {
  const workspace = project();
  workspace.profile('level_one', 'allowed_subagents: level_two');
  workspace.profile('level_two', 'allowed_subagents: level_three');
  workspace.profile('level_three');
  const observed = new Map<string, string[]>();
  const run = await runPrintMode({
    workspace,
    respond(ctx) {
      const task = firstUserText(ctx);
      observed.set(task, tools(ctx));
      if (task === 'three') return 'UNEXPECTED_LEVEL_THREE';
      if (task === 'two') {
        const offered = tools(ctx).filter(name => nested.includes(name));
        return `AT_CAP tools=${offered.join(',') || 'none'}`;
      }
      const [result] = toolResults(ctx);
      if (result) return result;
      return task === 'one' ? spawn('level_two', 'two') : spawn('level_one', 'one');
    },
  });
  expect(run.responseText).toContain('AT_CAP tools=none');
  expect(observed.get('one')).toEqual(expect.arrayContaining(nested));
  expect(observed.get('two')?.filter(name => nested.includes(name))).toEqual([]);
  expect(observed.has('three')).toBe(false);
});

it('holds a background child through its own foreground delegation and retrieves it by ID', async () => {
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
      if (task === 'delegate') return result ?? spawn('worker', 'nested work');
      if (!result) return spawn('delegator', 'delegate', true);
      return toolResults(ctx, 'get_subagent_result')[0] ?? poll(result);
    },
  });
  expect(run.responseText).toContain('BACKGROUND_NESTED_RESULT');
  expect(calls.filter(task => task === 'delegate')).toHaveLength(2);
  expect(calls.filter(task => task === 'nested work')).toHaveLength(1);
  expect(toolResults(run.parentSession, 'get_subagent_result')[0]).toContain('BACKGROUND_NESTED_RESULT');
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
        const seen = completions(ctx).map(row => row.result);
        return seen.includes('NUMBER_A_17') && seen.includes('NUMBER_B_42')
          ? 'FAN_OUT_FINAL NUMBER_A_17 NUMBER_B_42'
          : 'FAN_OUT_STARTED both running';
      }
      return toolResults(ctx)[0] ?? spawn('fan_out', 'fan out');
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
      if (task !== 'collect') return receipt ?? spawn('collector', 'collect');
      if (!receipt) return [spawn('worker', 'worker-read', true), spawn('worker', 'worker-unread', true)];
      [fetched] = toolResults(ctx, 'get_subagent_result');
      if (!fetched) return poll(receipt, true);
      const rows = completions(ctx);
      if (!rows.length) return 'COLLECTOR_DONE_EARLY';
      unreadId = receiptId(toolResults(ctx)[1], true);
      drains.push(...rows);
      return 'COLLECTOR_FINAL';
    },
  });
  expect(fetched).toContain('READ_RESULT_5');
  expect(run.responseText).toContain('COLLECTOR_FINAL');
  expect(drains).toMatchObject([{ id: unreadId, status: 'completed', result: 'UNREAD_RESULT_9' }]);
  expect(JSON.stringify(drains)).not.toContain('READ_RESULT_5');
});

it('delivers an oversized nested completion once and leaves its full result unread for wait:any', async () => {
  const workspace = project();
  workspace.profile('collector', `allowed_subagents: worker\npersist_session: true\nsession_dir: ${workspace.sessionDir}`);
  workspace.profile('worker');
  const answer = 'BEGIN_' + 'x'.repeat(4096) + '_END';
  let id: string | undefined;
  const run = await runPrintMode({
    workspace,
    respond(ctx) {
      const task = firstUserText(ctx);
      if (task === 'long report') return answer;
      const [receipt] = toolResults(ctx);
      if (task !== 'collect') return receipt ?? spawn('collector', 'collect');
      if (!receipt) return spawn('worker', 'long report', true);
      id = receiptId(receipt, true);
      const [notice] = completions(ctx);
      if (!notice) return 'Waiting for the report.';
      const [fetched] = toolResults(ctx, 'get_subagent_result');
      if (!fetched) return fauxToolCall('get_subagent_result', { agent_id: notice.id, wait: 'any' });
      return fetched.includes(answer) ? 'FULL_REPORT_RECEIVED' : 'Missing report';
    },
  });
  expect(run.responseText).toContain('FULL_REPORT_RECEIVED');
  // Check provenance before the SDK converts custom messages for the model.
  const [session] = await SessionManager.list(workspace.cwd, workspace.sessionDir);
  const branch = SessionManager.open(session.path).getBranch();
  expect(branch.filter(e => e.type === 'message' && e.message.role === 'user')).toHaveLength(1);
  const notices = branch.flatMap(e => e.type === 'custom_message' && e.customType === 'subagent-notification'
    ? [JSON.parse(String(e.content))] : []);
  expect(notices).toEqual([{ agent: 'worker', id, status: 'completed', truncated: true }]);
});

it('denies get and steer to a sibling while the nested agent and its owner are still running', async () => {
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
          nestedId = receiptId(receipts[0], true);
          await blocked;
          return 'OWNER_NESTED_ID:' + nestedId;
        }
        const [result] = toolResults(ctx, 'get_subagent_result');
        if (task === 'probe-child') {
          await vi.waitFor(() => expect(childRunning && nestedId).toBeTruthy(), { timeout: 5000 });
          if (!result) return fauxToolCall('get_subagent_result', { agent_id: nestedId });
          get = result;
          [steer] = toolResults(ctx, 'steer_subagent');
          if (!steer) return fauxToolCall('steer_subagent', { agent_id: nestedId, message: 'foreign guidance' });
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
    expect(run.manager.hasRunning()).toBe(false);
    await expect(run.manager.waitForAll()).resolves.toBeUndefined();
    expect(run.responseText).toContain('OWNERSHIP_PROBE_DONE');
    expect(get).toMatch(/^Nested agent not found or not owned by this parent:/i);
    expect(steer).toMatch(/^Running nested agent not found or not owned by this parent:/i);
    expect(get).not.toContain('OWNED_NESTED_RESULT');
    expect(steer).not.toContain('Steering message sent');
  } finally {
    release();
  }
});
