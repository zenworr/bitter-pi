import { existsSync, readFileSync } from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';
import { type ExtensionAPI, getAgentDir, SettingsManager } from '@earendil-works/pi-coding-agent';
import type { Settings } from '../agents/types.ts';

export const defaultMaxConcurrent = 10;
export const flag = (value: unknown) => typeof value === 'boolean' ? value : undefined;
function json(path: string): Record<string, unknown> {
  try { return JSON.parse(readFileSync(path, 'utf8')) ?? {}; }
  catch (error) {
    if (existsSync(path)) console.warn(`Ignoring malformed settings at ${path}: ${error}`);
    return {};
  }
}

export function settings(cwd: string, trusted: boolean): Settings {
  const global = json(join(getAgentDir(), 'subagents.json'));
  const project = trusted ? json(join(cwd, '.pi', 'subagents.json')) : {};
  // An invalid project value must not erase a valid global limit.
  const get = <T>(key: keyof Settings, parse: (value: unknown) => T) => parse(project[key]) ?? parse(global[key]);
  const integer = (key: keyof Settings, min: number, max: number, fallback: number) => get(key, value =>
    typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max ? value : undefined) ?? fallback;
  return {
    maxConcurrent: integer('maxConcurrent', 1, 1024, defaultMaxConcurrent),
    maxSubagentDepth: integer('maxSubagentDepth', 0, 16, 2),
    headlessWaitMinutes: integer('headlessWaitMinutes', 0, 1440, 0),
    widgetMode: get('widgetMode', v => v === 'all' || v === 'off' ? v : undefined) ?? 'all',
    rememberAgents: get('rememberAgents', flag) ?? true,
    showModel: get('showModel', flag) ?? false,
    showCost: get('showCost', flag) ?? false,
    reportUsage: get('reportUsage', flag) ?? true,
  };
}

// Pi resolves user auto-discovery from getGlobalSettings() before importing
// extensions. Its -path filter is exact, unlike !glob. Never persist it.
export function childSettings(cwd: string, agentDir: string, projectTrusted: boolean, root?: ExtensionAPI['events']) {
  const manager = SettingsManager.create(cwd, agentDir, { projectTrusted });
  const filters: string[] = [];
  root?.emit('bitter-pi:children:root-only', (file: unknown) => {
    if (typeof file === 'string' && isAbsolute(file) && dirname(file) === join(agentDir, 'extensions') && /\.[jt]s$/.test(file))
      filters.push(`-${file}`);
  });
  if (filters.length) {
    const exclusions = filters.slice(); // Only synchronous replies apply to this loader.
    const read = manager.getGlobalSettings.bind(manager);
    manager.getGlobalSettings = () => {
      const settings = read();
      return { ...settings, extensions: [...(settings.extensions ?? []), ...exclusions] };
    };
  }
  return manager;
}
