import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { DefaultResourceLoader } from "@earendil-works/pi-coding-agent";
import { expect, it } from "vitest";

it("loads and reloads the compiled Git package through Pi", async () => {
  const root = fileURLToPath(new URL("../", import.meta.url));
  const cwd = mkdtempSync(join(tmpdir(), "pi-subagents-package-"));
  try {
    const loader = new DefaultResourceLoader({ cwd, agentDir: cwd, additionalExtensionPaths: [root], noExtensions: true });
    for (let i = 0; i < 2; i++) {
      await loader.reload();
      const { extensions, errors } = loader.getExtensions();
      expect(errors).toEqual([]);
      expect(extensions.map(ext => ext.path)).toEqual([join(root, "dist/index.js")]);
      expect(extensions[0].tools.has("Agent")).toBe(true);
      expect(extensions[0].commands.has("agents")).toBe(true);
      expect(loader.getSkills().skills.some(skill => skill.name === "workflow-authoring")).toBe(true);
    }
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}, 30_000);
