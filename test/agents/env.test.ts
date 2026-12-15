import { execSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { describe, expect, it, vi } from "vitest";
import { detectEnv } from "../../src/agents/env.ts";

/** Minimal mock of pi.exec() that shells out via child_process. */
function mockPi(): ExtensionAPI {
  return {
    exec: async (command: string, args: string[], options?: { cwd?: string; timeout?: number }) => {
      try {
        const stdout = execSync(`${command} ${args.join(" ")}`, {
          cwd: options?.cwd,
          encoding: "utf-8",
          stdio: ["pipe", "pipe", "pipe"],
          timeout: options?.timeout,
        });
        return { stdout, stderr: "", code: 0, killed: false };
      } catch (err: any) {
        return { stdout: "", stderr: err.stderr ?? "", code: err.status ?? 1, killed: false };
      }
    },
  } as unknown as ExtensionAPI;
}

describe("detectEnv", () => {
  it("shares concurrent Git probes only within the same extension and cwd", async () => {
    const pi = mockPi();
    const other = mockPi();
    const exec = vi.spyOn(pi, "exec").mockResolvedValue({ code: 0, stdout: "true", stderr: "", killed: false });
    const second = vi.spyOn(other, "exec").mockRejectedValue(new Error("unavailable"));
    const same = Array.from({ length: 64 }, () => detectEnv(pi, "/repo"));
    const [changed, unavailable] = await Promise.all([detectEnv(pi, "/worktree"), detectEnv(other, "/repo")]);
    expect((await Promise.all(same)).every(env => env.isGitRepo)).toBe(true);
    expect(changed.isGitRepo).toBe(true);
    expect(unavailable.isGitRepo).toBe(false);
    expect(exec).toHaveBeenCalledTimes(4);
    second.mockResolvedValue({ code: 0, stdout: "true", stderr: "", killed: false });
    expect((await detectEnv(other, "/repo")).isGitRepo).toBe(true);
    exec.mockRejectedValue(new Error("removed"));
    expect((await detectEnv(pi, "/repo")).isGitRepo).toBe(false);
  });

  it("detects git repo in current project", async () => {
    const env = await detectEnv(mockPi(), process.cwd());
    expect(env.isGitRepo).toBe(true);
    expect(env.platform).toBe(process.platform);
  });

  it("returns branch name when on a branch", async () => {
    // Create a temp repo on a known branch to test branch detection
    const tmpDir = mkdtempSync(join(tmpdir(), "pi-env-branch-"));
    try {
      execSync("git init && git config user.email test@test.com && git config user.name Test && git checkout -b test-branch && git commit --allow-empty -m init", {
        cwd: tmpDir, stdio: "pipe",
      });
      const env = await detectEnv(mockPi(), tmpDir);
      expect(env.isGitRepo).toBe(true);
      expect(env.branch).toBe("test-branch");
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("detects non-git directory", async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), "pi-env-test-"));
    try {
      const env = await detectEnv(mockPi(), tmpDir);
      expect(env.isGitRepo).toBe(false);
      expect(env.branch).toBe("");
      expect(env.platform).toBe(process.platform);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
