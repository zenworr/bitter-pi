import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DefaultResourceLoader, SettingsManager, type MessageRenderOptions, type Theme } from '@earendil-works/pi-coding-agent';
import { validateToolArguments } from '@earendil-works/pi-ai';
import { visibleWidth } from '@earendil-works/pi-tui';
import { expect, it } from 'vitest';

const source = fileURLToPath(new URL('../../', import.meta.url));
const inventory: Record<string, string[]> = {
  agents: ['agent', 'agent_result', 'agent_steer', 'agent_stop', 'agent_history'],
  jobs: ['job_run', 'job_read', 'job_list', 'job_watch', 'job_cancel'],
  checkpoints: [], history: ['history'], archive: ['archive'], store: ['store_keys'], session: ['session', 'compact'], system: [],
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
        // Compare registrations before the Map can hide duplicate names or extra aliases.
        expect(extensions.flatMap(ext => [...ext.tools.keys()]).sort()).toEqual(names.flatMap(name => inventory[name]).sort());
        expect(extensions.some(ext => ext.handlers.has('cache_warming_decision'))).toBe(false);
        if (names === entries) {
          const agent = tools.get('agent')!.definition;
          for (const [key, value] of [['isolation', 'worktree'], ['max_turns', 3]] as const) {
            expect(() => validateToolArguments(agent, { type: 'toolCall', id: 'legacy', name: 'agent',
              arguments: { prompt: 'task', description: 'task', subagent_type: 'general-purpose', [key]: value } })).toThrow(/validation failed/i);
          }
          const render = extensions.find(ext => ext.tools.has('agent'))!.messageRenderers.get('subagent-notification')!;
          const details = { name: 'review', id: 'opaque-id', description: 'Inspect the report', status: 'completed', resultPreview: 'Verified.' };
          const theme = { fg: (_: string, value: string) => value } as Theme;
          const receipt = (expanded: boolean, others: typeof details[] = []) => render({ role: 'custom', timestamp: 0, customType: 'subagent-notification',
            content: 'raw marker', display: true, details: { ...details, others } }, { expanded } as MessageRenderOptions, theme)!;
          expect(receipt(false).render(40).map(s => s.trim())).toEqual(['✓ @review  Inspect the report']);
          expect(receipt(true).render(60).join('')).toMatch(/opaque-id.*Inspect the report.*Verified/);
          const group = receipt(false, [{ ...details, name: 'another', status: 'error' }]);
          expect(group.render(80).join('').trim()).toBe('✗ @another  ✓ @review');
          for (const width of [0, 1, 4, 8, 24, 40, 100]) {
            const lines = group.render(width);
            expect(lines).toHaveLength(1);
            expect(visibleWidth(lines[0])).toBeLessThanOrEqual(width);
          }
        }
        expect(extensions.some(ext => ext.commands.has('agents'))).toBe(has('agents'));
        expect(extensions.filter(ext => ext.handlers.has('session_before_compact')).map(ext => ext.path).sort())
          .toEqual(['checkpoints', 'session'].filter(has).map(name => join(source, entry(name))));
        expect(tools.get('store_keys')?.definition.exposure).toBe(has('store') ? 'codemode' : undefined);
      }
    }
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}, 30_000);
