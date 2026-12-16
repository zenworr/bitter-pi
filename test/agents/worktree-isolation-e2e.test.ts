import { execFileSync } from 'node:child_process';
import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fauxToolCall } from '@earendil-works/pi-ai';
import { expect, it } from 'vitest';
import { agentCall, delegate, firstUserText, project, runPrintMode, toolResults } from './helpers/print-mode-runner.ts';

const marker = 'agent-work.txt';

function repository(cwd: string) {
  const git = (...args: string[]) => execFileSync('git', args, {
    cwd, stdio: 'pipe', timeout: 10_000, encoding: 'utf8',
  }).trim();
  git('init');
  git('config', 'user.email', 'test@example.invalid');
  git('config', 'user.name', 'Test');
  writeFileSync(join(cwd, 'README.md'), '# Test repo');
  git('add', 'README.md');
  git('commit', '-m', 'initial');
  return git;
}

it('keeps the original project model scope for a nested launch from a worktree', async () => {
  const workspace = project({ scopeModels: true });
  const git = repository(workspace.cwd);
  writeFileSync(join(workspace.cwd, '.pi', 'settings.json'), JSON.stringify({ enabledModels: ['other/only'] }));
  workspace.profile('lead', 'tools: read\nextensions: false\nallowed_subagents: worker');
  workspace.profile('worker', 'tools: read\nextensions: false');
  const run = await runPrintMode({ workspace, respond(ctx) {
    const [result] = toolResults(ctx);
    if (result) return result;
    if (firstUserText(ctx) === 'nested work') return 'unexpected nested work';
    if (firstUserText(ctx) === 'lead work') return agentCall({
      subagent_type: 'worker', prompt: 'nested work', description: 'nested', model: 'faux/faux-1',
    });
    return agentCall({ subagent_type: 'lead', prompt: 'lead work', description: 'lead',
      run_in_background: false, isolation: 'worktree' });
  } });
  expect(run.results[0]).toContain('Model not in scope');
  expect(git('worktree', 'list').split('\n')).toHaveLength(1);
});

it.each([true, false])('isolates a real bash edit only when worktreeIsolation is enabled: %s', async enabled => {
  const workspace = project(enabled ? {} : { worktreeIsolation: false });
  const { cwd } = workspace;
  const git = repository(cwd);

  // Simulate a model with a cached schema even when the project disables isolation.
  const call = agentCall({
    prompt: 'Create the marker file.', description: 'worktree work',
    run_in_background: false, isolation: 'worktree',
  });
  const run = await runPrintMode({
    workspace,
    respond: delegate(call, ctx => toolResults(ctx, 'bash').length
      ? 'CHILD-EDITED-ITS-TREE'
      : fauxToolCall('bash', { command: `echo isolated > ${marker}` })),
  });
  const [result] = run.results;
  expect(result).toContain('CHILD-EDITED-ITS-TREE');
  expect(existsSync(join(cwd, marker))).toBe(!enabled);
  expect(git('worktree', 'list').split('\n')).toHaveLength(1);
  if (enabled) {
    const branch = /Changes saved to branch `(pi-agent-[\w.-]+)`/.exec(result)?.[1];
    expect(branch).toBeTruthy();
    expect(result).toContain(`Changes saved to branch \`${branch}\``);
    expect(git('branch', '--list', branch!)).toContain(branch!);
    expect(git('show', `${branch}:${marker}`)).toBe('isolated');
  } else {
    expect(git('branch', '--list', 'pi-agent-*')).toBe('');
    expect(result).not.toContain('Changes saved to branch');
  }
});
