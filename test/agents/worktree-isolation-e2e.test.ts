import { execFileSync } from 'node:child_process';
import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fauxToolCall } from '@earendil-works/pi-ai';
import { expect, it } from 'vitest';
import { agentCall, delegate, project, runPrintMode, toolResults } from './helpers/print-mode-runner.ts';

const marker = 'agent-work.txt';

it.each([true, false])('isolates a real bash edit only when worktreeIsolation is enabled: %s', async enabled => {
  const workspace = project(enabled ? {} : { worktreeIsolation: false });
  const { cwd } = workspace;
  const git = (...args: string[]) => execFileSync('git', args, {
    cwd, stdio: 'pipe', timeout: 10_000, encoding: 'utf8',
  }).trim();
  git('init');
  git('config', 'user.email', 'test@example.invalid');
  git('config', 'user.name', 'Test');
  writeFileSync(join(cwd, 'README.md'), '# Test repo');
  git('add', 'README.md');
  git('commit', '-m', 'initial');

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
