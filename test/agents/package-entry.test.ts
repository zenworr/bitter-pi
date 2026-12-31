import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DefaultResourceLoader, SettingsManager } from '@earendil-works/pi-coding-agent';
import { validateToolArguments } from '@earendil-works/pi-ai';
import { expect, it } from 'vitest';

const source = fileURLToPath(new URL('../../', import.meta.url));
const inventory: Record<string, string[]> = {
  agents: ['agent_run'], jobs: ['job_run'], browser: ['browser'], computer: ['computer'],
  checkpoints: [], history: [], archive: ['archive'], store: ['store_keys'], session: ['session', 'compact'], system: [],
};
const entries = Object.keys(inventory);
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
        // Shared tools register at session_start. Compare factory registrations before the Map can hide duplicate names or extra aliases.
        expect(extensions.flatMap(ext => [...ext.tools.keys()]).sort()).toEqual(names.flatMap(name => inventory[name]).sort());
        expect(extensions.some(ext => ext.handlers.has('cache_warming_decision'))).toBe(false);
        if (names === entries) {
          // Close desktop connections before Agents or Jobs can wait for subagents in print/JSON mode.
          expect(extensions.slice(0, 2).map(ext => ext.path)).toEqual(['computer', 'browser'].map(name => join(source, entry(name))));
          const agent = tools.get('agent_run')!.definition;
          for (const [key, value] of [['isolation', 'worktree'], ['max_turns', 3], ['run_in_background', true]] as const) {
            expect(() => validateToolArguments(agent, { type: 'toolCall', id: 'legacy', name: 'agent_run',
              arguments: { prompt: 'task', description: 'task', subagent_type: 'general-purpose', [key]: value } })).toThrow(/validation failed/i);
          }
          expect(extensions.find(ext => ext.tools.has('agent_run'))!.messageRenderers.has('subagent-notification')).toBe(true);
        }
        expect(extensions.some(ext => ext.commands.has('agents'))).toBe(has('agents'));
        // Release held input and end post-loop Browser sessions before Checkpoints contacts the provider.
        expect(extensions.filter(ext => ext.handlers.has('session_before_compact')).map(ext => ext.path))
          .toEqual(['computer', 'browser', 'checkpoints'].filter(has).map(name => join(source, entry(name))));
        expect(tools.get('store_keys')?.definition.exposure).toBe(has('store') ? 'codemode' : undefined);
      }
    }
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}, 30_000);
