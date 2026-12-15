import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DefaultResourceLoader, SettingsManager } from '@earendil-works/pi-coding-agent';
import { expect, it } from 'vitest';

const source = fileURLToPath(new URL('../../', import.meta.url));
const entries = ['agents', 'jobs', 'checkpoints', 'history', 'archive', 'store'];
const entry = (name: string) => `extensions/${name}.ts`;

it('loads, reloads and filters the package without a dispatcher', async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'bitter-pi-loader-'));
  try {
    for (const names of [entries, ...entries.map(name => [name]), ['jobs', 'history'], []]) {
      const spec = names === entries ? source : { source, extensions: names.map(entry) };
      const loader = new DefaultResourceLoader({
        cwd, agentDir: cwd, settingsManager: SettingsManager.inMemory({ packages: [spec] }),
        noSkills: true, noThemes: true, noPromptTemplates: true, noContextFiles: true,
      });
      for (let i = 0; i < (names === entries ? 2 : 1); i++) {
        await loader.reload();
        const { extensions, errors } = loader.getExtensions();
        expect(errors).toEqual([]);
        expect(extensions.map(ext => ext.path).sort()).toEqual(names.map(name => join(source, entry(name))).sort());
        const has = (name: string) => names.includes(name);
        const tools = new Map(extensions.flatMap(ext => [...ext.tools]));
        expect(tools.has('Agent')).toBe(has('agents'));
        expect(extensions.some(ext => ext.commands.has('agents'))).toBe(has('agents'));
        expect(tools.has('SubagentWorkflow')).toBe(false);
        expect(tools.has('background_run')).toBe(has('jobs'));
        expect(tools.has('history_file')).toBe(has('history'));
        expect(extensions.some(ext => ext.handlers.has('session_before_compact'))).toBe(has('checkpoints'));
        expect(tools.has('global_history_file')).toBe(has('archive'));
        expect(tools.get('store_keys')?.definition.exposure).toBe(has('store') ? 'codemode' : undefined);
      }
    }
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}, 30_000);
