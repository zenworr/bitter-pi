import { existsSync, readFileSync } from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';
import { type ExtensionAPI, type ExtensionRunner, getAgentDir, parseArgs, SettingsManager } from '@earendil-works/pi-coding-agent';
import { childBus } from './children.ts';
import type { Settings } from './inputs.ts';

export const defaultMaxConcurrent = 10;
export const flag = (value: unknown) => typeof value === 'boolean' ? value : undefined;
function json(path: string): Record<string, unknown> {
  try { return JSON.parse(readFileSync(path, 'utf8')) ?? {}; }
  catch (error) {
    if (existsSync(path)) console.warn(`Pi skipped all subagent settings in ${path}: ${error}`);
    return {};
  }
}

export function settings(cwd: string, trusted: boolean): Settings {
  const global = json(join(getAgentDir(), 'subagents.json'));
  const project = trusted ? json(join(cwd, '.pi', 'subagents.json')) : {};
  // An invalid project value must not erase a valid global limit.
  const get = <T>(key: keyof Settings, parse: (value: unknown) => T) => parse(project[key]) ?? parse(global[key]);
  const integer = (key: keyof Settings, min: number) => get(key, value =>
    typeof value === 'number' && Number.isSafeInteger(value) && value >= min ? value : undefined);
  return {
    maxConcurrent: integer('maxConcurrent', 1) ?? defaultMaxConcurrent,
    maxSubagentDepth: integer('maxSubagentDepth', 0) ?? null,
    widgetMode: get('widgetMode', v => v === 'all' || v === 'off' ? v : undefined) ?? 'all',
    rememberAgents: get('rememberAgents', flag) ?? true,
    showModel: get('showModel', flag) ?? false,
    showCost: get('showCost', flag) ?? false,
    reportUsage: get('reportUsage', flag) ?? true,
  };
}

// Pi resolves user auto-discovery from getGlobalSettings() before importing
// extensions. Its -path filter is exact, unlike !glob. Never persist it.
function fileSettings(cwd: string, agentDir: string, projectTrusted: boolean, root?: ExtensionAPI['events']) {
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

// Resolve when opening the session, not at registration: file defaults can change while queued.
// A supplied directory always pairs with private settings and no automatic discovery.
export function childResources({ ctx: { cwd }, rootEvents, inputs, piSettings }: {
  ctx: { cwd: string }; rootEvents?: ExtensionAPI['events']; inputs?: { agentDir: string };
  piSettings?: ReturnType<ExtensionAPI['getSettings']>;
}, trusted: boolean, enabled = true) {
  const cli: Partial<ReturnType<typeof parseArgs>> = inputs ? {} : parseArgs(process.argv.slice(2));
  const agentDir = inputs ? inputs.agentDir : getAgentDir();
  const disabled = !enabled || !!cli.noExtensions;
  const settingsManager = inputs ? SettingsManager.inMemory({ ...piSettings, cacheWarming: 'off' }, { projectTrusted: false })
    : fileSettings(cwd, agentDir, trusted, disabled ? undefined : rootEvents);
  const disabledBuiltinExtensions = (cli.extensions ?? []).flatMap(path =>
    path.startsWith('-builtin:') ? [path.slice('-builtin:'.length)] : []);
  if (cli.noMcp) disabledBuiltinExtensions.push('mcp');
  // Pi reserves unknownFlags for extensions. Match only this child's registrations
  // before session_start; even --flag=false means true for a boolean flag.
  function applyFlags(runner: ExtensionRunner) {
    if (!cli.unknownFlags?.size) return;
    for (const [name, flag] of runner.getFlags()) {
      const value = cli.unknownFlags.get(name);
      if (value === undefined) continue;
      if (flag.type === 'boolean') runner.setFlagValue(name, true);
      else if (typeof value === 'string') runner.setFlagValue(name, value);
    }
  }
  return { cli, disabled, applyFlags, loader: {
    cwd, agentDir, settingsManager, eventBus: childBus(), systemPrompt: '', appendSystemPrompt: [],
    noContextFiles: true, noPromptTemplates: true, noThemes: true, noSkills: true,
    noExtensions: !!inputs || disabled, disabledBuiltinExtensions,
  } };
}
