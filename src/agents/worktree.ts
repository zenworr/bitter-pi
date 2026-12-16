import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { lstat, mkdtemp, realpath, rmdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

export async function checkout(pi: ExtensionAPI, base: string, id: string) {
  async function git(cwd: string, ...args: string[]) {
    const result = await pi.exec('git', args, { cwd, timeout: 30_000 });
    if (result.code !== 0 || result.killed || result.truncated) {
      const reason = result.killed ? 'interrupted' : `exit ${result.code}`;
      throw new Error(`git ${args[0]} failed (${reason}): ${result.stderr.trim()}`);
    }
    return result.stdout.replace(/\r?\n$/, '');
  }

  if (['GIT_DIR', 'GIT_COMMON_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE'].some(key => process.env[key])) {
    throw new Error('Cannot isolate a worktree with Git directory or index overrides');
  }
  const start = await git(base, 'rev-parse', 'HEAD');
  const prefix = await git(base, 'rev-parse', '--show-prefix');
  // Check the pinned commit before allocating a worktree or running checkout hooks.
  if (prefix && !await git(base, '--literal-pathspecs', 'ls-tree', '-d', '--full-tree', start, '--', prefix.slice(0, -1))) {
    throw new Error('Cannot create worktree: project path must be a directory in HEAD, not a symlink');
  }
  const path = await mkdtemp(join(await realpath(tmpdir()), 'pi-agent-'));
  const cwd = resolve(path, prefix);
  const identity = () => git(path, 'rev-parse', '--absolute-git-dir');
  let original: string;
  try {
    await git(base, 'worktree', 'add', '--detach', path, start);
    const project = await lstat(cwd);
    if (!project.isDirectory() || await realpath(cwd) !== cwd) throw new Error('Project path is a symlink or not a directory');
    const root = await git(cwd, 'rev-parse', '--show-toplevel');
    if (await realpath(root) !== path) {
      throw new Error('Project directory is not inside the new worktree');
    }
    original = await identity();
  } catch (error) {
    // A failing checkout hook can leave a populated worktree. Only discard an empty allocation.
    await rmdir(path).catch(() => {});
    throw new Error(`Cannot create worktree at ${path}: ${error}`);
  }

  async function finish(description: string, keep: boolean) {
    let note = '';
    try {
      if (keep) return { lost: true, note: `\n\nWorktree kept at \`${path}\` (error or tool still running).` };
      if (await realpath(path) !== path || await identity() !== original) throw new Error('Worktree replaced');
      if (await git(path, 'branch', '--show-current')) throw new Error('Worktree no longer detached');
      const dirty = await git(path, 'status', '--porcelain', '--untracked-files=normal', '--ignore-submodules=none');
      if (dirty) {
        await git(path, 'add', '-A');
        await git(path, 'commit', '-m', `pi-agent: ${description.slice(0, 200)}`);
      }
      const head = await git(path, 'rev-parse', 'HEAD');
      if (dirty && head === start) throw new Error('Commit did not advance HEAD');
      if (head !== start) {
        const branch = `pi-agent-${id.replace(/[^\w-]/g, '-').slice(0, 100)}-${path.slice(-6)}`;
        await git(path, 'branch', branch, head);
        note = `\n\nChanges saved to branch \`${branch}\` in \`${base}\`.`;
      }
      await git(base, 'worktree', 'remove', path);
      return { lost: head !== start, note };
    } catch (error) {
      return { lost: true, note: `${note}\n\nWorktree kept at \`${path}\`: ${error}` };
    }
  }
  return { cwd, path, finish };
}
