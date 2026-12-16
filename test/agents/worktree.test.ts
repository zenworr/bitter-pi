import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { checkout } from '../../src/agents/worktree.ts';

let sandbox: string, repo: string;
let env: NodeJS.ProcessEnv;
function git(cwd: string, ...args: string[]) {
  return execFileSync('git', args, { cwd, env, encoding: 'utf8', stdio: 'pipe' }).trim();
}

// Like pi.exec, report a failure rather than throwing. Do not inherit host Git config or repository overrides.
function host(interrupt?: (args: string[]) => boolean) {
  const exec: ExtensionAPI['exec'] = async (command, args, options) => {
    if (interrupt?.(args)) return { code: 0, killed: true, truncated: false, stdout: '', stderr: 'interrupted' };
    const result = spawnSync(command, args, { cwd: options?.cwd, timeout: options?.timeout, env, encoding: 'utf8' });
    return { code: result.status ?? 1, killed: !!result.signal, truncated: false, stdout: result.stdout, stderr: result.stderr ?? '' };
  };
  return { exec } as ExtensionAPI;
}

beforeEach(() => {
  sandbox = realpathSync.native(mkdtempSync(join(tmpdir(), 'worktree-test-')));
  for (const key of ['TMPDIR', 'TEMP', 'TMP']) vi.stubEnv(key, sandbox);
  for (const key of ['GIT_DIR', 'GIT_COMMON_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE']) vi.stubEnv(key, undefined);
  env = { PATH: process.env.PATH, HOME: sandbox, GIT_CONFIG_NOSYSTEM: '1', GIT_CEILING_DIRECTORIES: sandbox };
  repo = join(sandbox, 'source repo');
  mkdirSync(join(repo, 'pkg'), { recursive: true });
  git(repo, 'init', '-b', 'main');
  git(repo, 'config', 'user.name', 'Test');
  git(repo, 'config', 'user.email', 'test@example.invalid');
  writeFileSync(join(repo, 'pkg', 'file'), 'initial');
  git(repo, 'add', '.');
  git(repo, 'commit', '-m', 'base');
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(sandbox, { recursive: true, force: true });
});

it('isolates concurrent copies at the requested subdirectory and removes clean ones only', async () => {
  const alias = join(sandbox, 'package');
  symlinkSync(join(repo, 'pkg'), alias, 'dir');
  const [a, b] = await Promise.all([checkout(host(), alias, '../../x'), checkout(host(), repo, '../../x')]);
  expect(dirname(a.path)).toBe(sandbox);
  expect(a.cwd).toBe(join(a.path, 'pkg'));
  expect(b.cwd).toBe(b.path);
  expect(a.path).not.toBe(b.path);
  expect(await a.finish('empty', false)).toEqual({ lost: false, note: '' });
  expect(existsSync(a.path)).toBe(false);
  expect(existsSync(b.path)).toBe(true);
  expect(await b.finish('empty', false)).toEqual({ lost: false, note: '' });
  expect(git(repo, 'worktree', 'list').split('\n')).toHaveLength(1);
  expect(git(repo, 'branch', '--list', 'pi-agent-*')).toBe('');
});

it('saves edits and existing commits on distinct branches, without changing the source checkout', async () => {
  git(repo, 'branch', 'pi-agent-same');
  git(repo, 'config', 'status.showUntrackedFiles', 'no');
  const a = await checkout(host(), join(repo, 'pkg'), 'same');
  writeFileSync(join(a.cwd, 'extra'), 'new');
  const saved = await a.finish('literal $(echo hi) "quoted"', false);
  expect(saved.lost).toBe(true);
  const branch = /Changes saved to branch `(pi-agent-same-[\w-]+)`/.exec(saved.note)![1];
  expect(saved.note).not.toContain('git merge');
  expect(git(repo, 'show', `${branch}:pkg/extra`)).toBe('new');
  expect(git(repo, 'log', '-1', '--format=%s', branch)).toBe('pi-agent: literal $(echo hi) "quoted"');
  expect(existsSync(a.path)).toBe(false);
  expect(existsSync(join(repo, 'pkg', 'extra'))).toBe(false);

  const b = await checkout(host(), repo, 'same');
  writeFileSync(join(b.cwd, 'pkg', 'file'), 'edited');
  git(b.path, 'commit', '-am', 'agent commit');
  const sha = git(b.path, 'rev-parse', 'HEAD');
  const result = await b.finish('done', false);
  expect(result.lost).toBe(true);
  const other = /Changes saved to branch `(pi-agent-same-[\w-]+)`/.exec(result.note)![1];
  expect(other).not.toBe(branch);
  expect(git(repo, 'rev-parse', other)).toBe(sha);
  expect(git(repo, 'rev-parse', 'pi-agent-same')).toBe(git(repo, 'rev-parse', 'HEAD'));
  expect(git(repo, 'status', '--porcelain', '-u')).toBe('');
  expect(existsSync(b.path)).toBe(false);
});

it('starts from HEAD only and discards ignored output on cleanup', async () => {
  writeFileSync(join(repo, 'pkg', 'file'), 'staged');
  git(repo, 'add', 'pkg/file');
  writeFileSync(join(repo, 'local'), 'untracked');
  writeFileSync(join(repo, '.git/info/exclude'), 'ignored\n');
  const tree = await checkout(host(), repo, 'clean');
  expect(readFileSync(join(tree.cwd, 'pkg', 'file'), 'utf8')).toBe('initial');
  expect(existsSync(join(tree.cwd, 'local'))).toBe(false);
  writeFileSync(join(tree.cwd, 'ignored'), 'temporary');
  expect(await tree.finish('clean', false)).toEqual({ lost: false, note: '' });
  expect(existsSync(tree.path)).toBe(false);
});

it('rejects an untracked project directory before adding a worktree', async () => {
  const local = join(repo, 'pkg', 'local');
  mkdirSync(local);
  const calls = vi.fn(() => false);
  await expect(checkout(host(calls), local, 'local')).rejects.toThrow('directory in HEAD');
  expect(calls).not.toHaveBeenCalledWith(expect.arrayContaining(['worktree', 'add']));
  expect(git(repo, 'worktree', 'list').split('\n')).toHaveLength(1);
});

it('rejects missing HEAD and interrupted adds before launch', async () => {
  const empty = join(sandbox, 'empty');
  mkdirSync(empty);
  git(empty, 'init');
  await expect(checkout(host(), empty, 'empty')).rejects.toThrow('rev-parse');
  const interrupted = host(args => args[0] === 'worktree' && args[1] === 'add');
  await expect(checkout(interrupted, repo, 'failed')).rejects.toThrow('interrupted');
});

it.each(['true', 'false'])('rejects a project symlink out of the copy with core.symlinks=%s', async symlinks => {
  const local = join(repo, 'local');
  symlinkSync(join(repo, 'pkg'), local, 'dir');
  git(repo, 'add', 'local');
  git(repo, 'commit', '-m', 'link to source');
  expect(git(repo, 'ls-tree', 'HEAD', 'local')).toMatch(/^120000 /);
  git(repo, 'config', 'core.symlinks', symlinks);
  rmSync(local);
  mkdirSync(local);
  await expect(checkout(host(), local, 'escaped')).rejects.toThrow('symlink');
});

it('rejects a failed post-checkout hook and reports the recoverable path', async () => {
  writeFileSync(join(repo, '.git/hooks/post-checkout'), '#!/bin/sh\necho partial > evidence\nexit 1\n', { mode: 0o755 });
  const failure = await checkout(host(), repo, 'hook').catch(error => String(error));
  const listed = git(repo, 'worktree', 'list', '--porcelain').split('worktree ')[2].split(/\r?\n/)[0];
  const path = realpathSync.native(listed);
  expect(failure).toContain(path);
  expect(readFileSync(join(path, 'evidence'), 'utf8')).toBe('partial\n');
});

it('does not even inspect or stage files when told to keep a running tool’s copy', async () => {
  const calls: string[][] = [];
  const tree = await checkout(host(args => { calls.push(args); return false; }), repo, 'busy');
  calls.length = 0;
  writeFileSync(join(tree.path, 'unfinished'), 'partial');
  expect(await tree.finish('busy', true)).toEqual({ lost: true, note: expect.stringContaining(tree.path) });
  expect(calls).toEqual([]);
  expect(git(tree.path, 'status', '--porcelain')).toBe('?? unfinished');
});

it('honors rejecting commit hooks and leaves the staged work recoverable', async () => {
  const tree = await checkout(host(), repo, 'hook');
  const hook = join(repo, '.git/hooks/pre-commit');
  writeFileSync(hook, '#!/bin/sh\necho rejected >&2\nexit 1\n', { mode: 0o755 });
  writeFileSync(join(tree.path, 'result'), 'recover me');
  const result = await tree.finish('blocked', false);
  expect(result.lost).toBe(true);
  expect(result.note).toContain(tree.path);
  expect(result.note).toContain('rejected');
  expect(git(tree.path, 'show', ':result')).toBe('recover me');
  expect(git(repo, 'branch', '--list', 'pi-agent-*')).toBe('');
});

it('refuses to commit to an unrelated branch checked out by the agent', async () => {
  const tree = await checkout(host(), repo, 'attached');
  git(tree.path, 'switch', '-c', 'other');
  writeFileSync(join(tree.path, 'result'), 'recover me');
  expect(await tree.finish('attached', false)).toEqual({ lost: true, note: expect.stringContaining(tree.path) });
  expect(git(repo, 'rev-parse', 'other')).toBe(git(repo, 'rev-parse', 'HEAD'));
  expect(git(tree.path, 'status', '--porcelain')).toBe('?? result');
});

it('does not operate on a different worktree substituted at the allocated path', async () => {
  const a = await checkout(host(), repo, 'original');
  const b = await checkout(host(), repo, 'replacement');
  renameSync(a.path, join(sandbox, 'old'));
  renameSync(b.path, a.path);
  writeFileSync(join(a.path, 'unrelated'), 'do not touch');
  expect(await a.finish('substituted', false)).toEqual({ lost: true, note: expect.stringContaining(a.path) });
  expect(git(a.path, 'status', '--porcelain')).toBe('?? unrelated');
});

it('keeps detached commits reachable after branch creation fails', async () => {
  const tree = await checkout(host(args => args[0] === 'branch' && args[1].startsWith('pi-agent-')), repo, 'fail');
  writeFileSync(join(tree.path, 'result'), 'recover me');
  expect(await tree.finish('failed branch', false)).toEqual({ lost: true, note: expect.stringContaining(tree.path) });
  expect(git(tree.path, 'show', 'HEAD:result')).toBe('recover me');
});

it('does not force-remove edits left by a post-commit hook', async () => {
  const tree = await checkout(host(), repo, 'late');
  writeFileSync(join(repo, '.git/hooks/post-commit'), '#!/bin/sh\necho late > extra\n', { mode: 0o755 });
  writeFileSync(join(tree.path, 'result'), 'committed');
  const result = await tree.finish('post-commit edit', false);
  expect(result.lost).toBe(true);
  expect(result.note).toContain(tree.path);
  expect(readFileSync(join(tree.path, 'extra'), 'utf8')).toBe('late\n');
});

it('reports both branch and retained path when removal is refused', async () => {
  const tree = await checkout(host(), repo, 'locked');
  git(repo, 'worktree', 'lock', tree.path);
  writeFileSync(join(tree.path, 'result'), 'recover me');
  const result = await tree.finish('locked', false);
  expect(result.lost).toBe(true);
  expect(result.note).toContain(tree.path);
  expect(result.note).toContain('Changes saved to branch `pi-agent-locked-');
  expect(existsSync(tree.path)).toBe(true);
});
