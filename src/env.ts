/**
 * env.ts — Detect environment info (git, platform) for subagent system prompts.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { EnvInfo } from "./types.js";

// Share only concurrent probes in the same host and directory. A later spawn
// must see a checkout, worktree change, or recovery after a failed Git call.
const probes = new WeakMap<ExtensionAPI, Map<string, Promise<EnvInfo>>>();

export function detectEnv(pi: ExtensionAPI, cwd: string): Promise<EnvInfo> {
  const pending = probes.get(pi) ?? new Map<string, Promise<EnvInfo>>();
  const current = pending.get(cwd);
  if (current) return current;
  probes.set(pi, pending);
  const result = probeEnv(pi, cwd).finally(() => pending.delete(cwd));
  pending.set(cwd, result);
  return result;
}

async function probeEnv(pi: ExtensionAPI, cwd: string): Promise<EnvInfo> {
  let isGitRepo = false;
  let branch = "";

  try {
    const result = await pi.exec("git", ["rev-parse", "--is-inside-work-tree"], { cwd, timeout: 5000 });
    isGitRepo = result.code === 0 && result.stdout.trim() === "true";
  } catch {
    // Not a git repo or git not installed
  }

  if (isGitRepo) {
    try {
      const result = await pi.exec("git", ["branch", "--show-current"], { cwd, timeout: 5000 });
      branch = result.code === 0 ? result.stdout.trim() : "unknown";
    } catch {
      branch = "unknown";
    }
  }

  return {
    isGitRepo,
    branch,
    platform: process.platform,
  };
}
