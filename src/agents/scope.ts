import { readFileSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { registerSessionResourceCleanup } from '@earendil-works/pi-ai';
import {
  type AgentSession, type ExtensionAPI, type RegisteredTool, DefaultPackageManager, DefaultResourceLoader, SettingsManager,
  createCodemodeExtension, createEventBus, createMcpExtension, createToolSearchExtension, getAgentDir, parseArgs,
} from '@earendil-works/pi-coding-agent';
import type { Bridge, ChildOptions } from './types.ts';
import { prompt, scopedRules } from './prompt.ts';

const standard = ['read', 'bash', 'edit', 'write', 'grep', 'find', 'ls'];
const builtins = [...standard, 'powershell'];
const reserved = ['Agent', 'get_subagent_result', 'steer_subagent', 'stop_subagent',
  'subagent_history_file', 'parent_history_file'];
const legacy: Record<string, string[]> = {
  agents: ['pi-subagents', 'dist'], jobs: ['pi-background', 'src'], archive: ['pi-global-memory', 'src'],
  history: ['pi-native-compaction', 'src'], checkpoints: ['pi-native-compaction', 'src'], store: ['codemode-store'],
};

function toolName(name: string) {
  if (name.startsWith('mcp__') && !name.slice(5).includes('__')) return `${name}__*`;
  const lower = name.toLowerCase();
  return lower === 'glob' ? 'find' : lower === 'multiedit' ? 'edit' : builtins.includes(lower) ? lower : name;
}

// Only the nearest manifest can lend its package name, and only to declared entries.
function aliases(path: string) {
  const base = basename(path);
  const name = (/^index\.[jt]s$/.test(base) ? basename(dirname(path)) : base.replace(/\.[jt]s$/, '')).toLowerCase();
  if (path.startsWith('builtin:')) return [name];
  try {
    // Walk from one native path: no mixed Windows short/long paths or process-cached package boundaries.
    const file = realpathSync.native(path);
    let dir = dirname(file);
    while (basename(dir) !== 'node_modules' && !statSync(join(dir, 'package.json'), { throwIfNoEntry: false })) {
      if (dirname(dir) === dir) return [name];
      dir = dirname(dir);
    }
    if (basename(dir) === 'node_modules') return [name];
    const pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'));
    const entries = pkg.pi?.extensions;
    if (typeof pkg.name !== 'string' || !Array.isArray(entries) || !entries.some(entry => {
      if (typeof entry !== 'string') return false;
      const child = relative(resolve(dir, entry), file);
      return !isAbsolute(child) && child !== '..' && !child.startsWith('..' + sep);
    })) return [name];
    const short = basename(pkg.name).toLowerCase();
    return [name, short, ...(short === 'bitter-pi' && Object.hasOwn(legacy, name) ? legacy[name] : [])];
  } catch { return [name]; }
}

function pattern(entry: string) {
  const parts = entry.split('*').map(part => part.replace(/[.+?^${}()|[\]\\]/g, '\\$&'));
  return new RegExp(`^${parts.join('.*')}$`);
}

function toolPolicy(o: ChildOptions, cli: ReturnType<typeof parseArgs>, defaults: string[] = []) {
  const { profile, isolated } = o.job;
  const injected = isolated ? [] : o.customTools.map(tool => tool.name);
  const deny = new Set([...reserved.filter(name => !injected.includes(name)), ...(cli.excludeTools ?? [])]);
  for (const name of profile.disallowedTools ?? []) deny.add(name).add(toolName(name));
  for (const entry of cli.tools ?? []) if (entry.startsWith('-')) deny.add(entry.slice(1));
  for (const [old, name] of [['memory_search', 'global_history_file'], ['recall', 'history_file']]) {
    const off = defaults.includes(`-${old}`) || defaults.includes(`-${name}`);
    if (deny.has(old) || (off && !defaults.includes(`+${name}`))) deny.add(name);
  }

  const requested = new Set<string>();
  const selectors = new Map<string, Set<string>>();
  const mcp: RegExp[] = [];
  const unknown: string[] = [];
  for (const entry of profile.tools?.map(toolName) ?? standard) {
    if (entry.startsWith('ext:')) {
      if (isolated) continue;
      const [owner, tool] = entry.slice(4).split(/\/(.*)/);
      const key = owner.trim().toLowerCase();
      if (!key) continue;
      const names = selectors.get(key) ?? new Set<string>();
      if (tool?.trim()) names.add(tool.trim());
      selectors.set(key, names);
    } else if (entry.startsWith('mcp__')) {
      mcp.push(pattern(entry));
      requested.add(entry);
    } else if (entry === '*' || entry.toLowerCase() === 'all') {
      for (const name of standard) requested.add(name);
    } else if (builtins.includes(entry)) requested.add(entry);
    else unknown.push(entry);
  }
  for (const name of builtins) if (!requested.has(name)) deny.add(name);
  const tools = [...builtins, ...injected].filter(name => !deny.has(name));

  // Pi writes registrations into Extension.tools even after bind. Keep denied claims hidden,
  // not deleted: a duplicate must not promote a different owner. Pi applies hidden to both
  // declarations and indirect reachability (including tool_search and Code Mode discovery).
  const owners = new Map<string, Set<string>>();
  class Registrations extends Map<string, RegisteredTool> {
    override set(name: string, registration: RegisteredTool) {
      const { sourceInfo, definition } = registration;
      const selected = owners.get(sourceInfo.path);
      let allowed = !selectors.size || (selected && (!selected.size || selected.has(name)));
      if (mcp.length) {
        if (name.startsWith('mcp__')) allowed = mcp.some(test => test.test(name));
        if (['read_mcp_resource', 'list_mcp_resources', 'list_mcp_resource_templates'].includes(name)) allowed = false;
        if (name === 'codemode' || name === 'tool_search') allowed = true;
      }
      if (!allowed) registration = { sourceInfo, definition: { ...definition, exposure: 'hidden' } };
      else if (definition.defaultActive === false && (selected?.has(name) || requested.has(name)))
        registration = { sourceInfo, definition: { ...definition, defaultActive: true } };
      return super.set(name, registration);
    }
  }

  return { tools, deny, selectors, owners, Registrations, unknown, mcp };
}

export async function scope(o: ChildOptions, systemPrompt?: string) {
  const { ctx, job: { profile, isolated }, config: { cwd: configCwd }, resetHistory } = o;
  const cli = parseArgs(process.argv.slice(2));
  const agentDir = getAgentDir();
  const settings = SettingsManager.create(configCwd, agentDir, { projectTrusted: ctx.isProjectTrusted() });
  const { tools, deny, selectors, owners, Registrations, unknown, mcp } = toolPolicy(o, cli, settings.getSettings().defaultTools);
  const warn = (message: string) => ctx.ui?.notify(`Agent '${profile.name}': ${message}`, 'warning');
  const noSkills = isolated || profile.skills === false || Array.isArray(profile.skills);
  const extensions = isolated || profile.extensions === false ? [] : profile.extensions;
  const disabled = Array.isArray(extensions) && !extensions.length;
  systemPrompt ??= prompt(o);
  if (disabled) systemPrompt = scopedRules(systemPrompt, o.parentTools, tools);
  const include = new Set<string>();
  let paths: string[] = [];
  for (const entry of Array.isArray(extensions) ? extensions : ['*']) {
    if (/[/\\]|^~/.test(entry)) {
      const path = resolve(configCwd, entry.replace(/^~(?=[/\\]|$)/, homedir()));
      const project = path === resolve(configCwd) || path.startsWith(resolve(configCwd) + sep);
      if (settings.isProjectTrusted() || !project) paths.push(path);
      else warn(`Untrusted project extension: ${path}`);
    } else include.add(entry.toLowerCase());
  }
  const all = include.delete('*');
  const exclude = new Set(profile.excludeExtensions?.map(name => name.toLowerCase()));
  for (const entry of cli.extensions ?? []) if (entry.startsWith('-')) exclude.add(entry.slice(1).toLowerCase());

  // Filtering after import is too late: factories can subscribe to Jobs, register providers
  // and replace SDK bridges. Only filtered profiles need an explicit discovery pass.
  const source = { cwd: configCwd, agentDir, settingsManager: settings };
  const filtered = !disabled && ((!all && include.size > 0) || exclude.size > 0);
  const cache = new Map<string, string[]>();
  if (filtered) {
    const manager = new DefaultPackageManager({ ...source, builtinExtensions: ['codemode', 'tool-search', 'mcp'] });
    const extra = await manager.resolveExtensionSources(paths, { temporary: true });
    const regular = cli.noExtensions ? [] : (await manager.resolve()).extensions;
    const exact = new Set(extra.extensions.filter(e => e.enabled).map(e => e.path));
    paths = [];
    for (const { path, enabled } of [...extra.extensions, ...regular]) {
      if (!enabled || cache.has(path)) continue;
      const names = aliases(path);
      cache.set(path, names);
      if (names.some(name => exclude.has(name))) continue;
      if (all || exact.has(path) || names.some(name => include.has(name))) paths.push(path);
    }
  }
  const events = createEventBus();
  const loaded = new Set<string>();
  let session: AgentSession;
  let unsubscribe: (() => void) | undefined;
  function gate(pi: ExtensionAPI) {
    if (!disabled && o.parentTools) pi.on('before_agent_start', ({ systemPromptOptions: opts }) => {
      if (opts.customPrompt) opts.customPrompt = scopedRules(opts.customPrompt, o.parentTools, opts.selectedTools);
    });
    pi.on('agent_end', resetHistory);
    pi.on('session_tree', resetHistory);
    pi.on('session_shutdown', () => { unsubscribe?.(); return resetHistory(); });
    pi.on('tool_call', ({ toolName }) => {
      const effective = session.getToolDefinition(toolName);
      if (!effective || effective.exposure === 'hidden')
        return { block: true, reason: `Tool "${toolName}" is not available to this subagent.` };
    });
  }
  const resourceLoader = new DefaultResourceLoader({
    ...source, eventBus: events,
    systemPrompt: '', systemPromptOverride: () => systemPrompt, appendSystemPrompt: [],
    noContextFiles: true, noPromptTemplates: true, noThemes: true, noSkills,
    skillsOverride: noSkills ? () => ({ skills: [], diagnostics: [] }) : undefined,
    noExtensions: !all || filtered || cli.noExtensions, additionalExtensionPaths: paths,
    disabledBuiltinExtensions: cli.noMcp ? ['mcp'] : [],
    extensionFactories: isolated ? [] : [
      { name: 'codemode', builtin: true, replaceable: true, factory: createCodemodeExtension() },
      { name: 'tool-search', builtin: true, replaceable: true, factory: createToolSearchExtension() },
      { name: 'mcp', builtin: true, replaceable: true, factory: createMcpExtension() },
      { name: 'child-scope', hidden: true, factory: gate },
    ],
    extensionsOverride: !selectors.size && !include.size && !mcp.length ? undefined : base => {
      owners.clear();
      for (const ext of base.extensions) {
        if (ext.path === '<inline:child-scope>') continue;
        const names = cache.get(ext.path) ?? (include.size || selectors.size ? aliases(ext.path) : []);
        for (const name of names) {
          loaded.add(name);
          const selection = selectors.get(name);
          if (selection && !owners.get(ext.path)?.size) owners.set(ext.path, selection);
        }
        if (selectors.size || mcp.length) ext.tools = new Registrations(ext.tools);
      }
      return base;
    },
  });
  await resourceLoader.reload();
  const discovered = new Set([...cache.values()].flat());
  for (const { path, error } of resourceLoader.getExtensions().errors) if (paths.includes(path)) warn(`${path}: ${error}`);
  for (const name of unknown) warn(`Unknown built-in tool: ${name}`);
  if (mcp.length && disabled) warn('mcp__ tools need extensions');
  if (!isolated) for (const name of exclude) if (!discovered.has(name)) warn(`Unmatched exclude_extensions: ${name}`);
  for (const name of include) if (!loaded.has(name)) warn(`Extension not loaded: ${name}`);
  const missing = [...selectors.keys()].filter(name => !loaded.has(name));
  for (const name of missing) warn(`Extension not loaded: ext:${name}`);
  const possible = resourceLoader.getExtensions().extensions.some(ext => ext.path !== '<inline:child-scope>')
    && (!selectors.size || owners.size || mcp.length);
  if (!possible && !tools.length && (unknown.length || missing.length)) {
    const invalid = [...unknown, ...missing.map(name => `ext:${name}`)];
    throw Error(`Agent '${profile.name}' would be spawned with zero tools: ${invalid.join(', ')} resolved to nothing.`);
  }

  // The trusted configuration belongs to the parent, not an unrelated execution directory.
  const settingsManager = resolve(o.cwd) === resolve(configCwd) ? settings
    : SettingsManager.inMemory(settings.getSettings(), { projectTrusted: false });
  // Cap only this child's global-only warming mode. Pi cancels refreshes on settle;
  // setCacheWarmingMode would persist to the user's settings, even from a child.
  const warming = settings.getCacheWarmingMode.bind(settings);
  settingsManager.getCacheWarmingMode = () => warming() === 'off' ? 'off' : 'streaming';
  return {
    resourceLoader, settingsManager, tools: disabled ? tools : undefined, excludeTools: [...deny],
    bind(child: AgentSession): Bridge | undefined {
      session = child;
      unsubscribe = registerSessionResourceCleanup(id => {
        if (id !== undefined && id !== child.sessionId) return;
        unsubscribe?.();
        void resetHistory().catch(() => {});
      });
      events.emit('bitter-pi:delegated', true);
      let bridge: Bridge | undefined;
      events.emit('pi-background:child:v1', { attach: (value: Bridge) => { bridge = value; } });
      return bridge;
    },
    narrow(child: AgentSession) {
      if (disabled) return;
      const active = new Set(child.getActiveToolNames());
      const missing = child.getAllTools().filter(({ name, exposure }) => !active.has(name)
        && (exposure === 'direct' || exposure === 'model-only') && child.getToolDefinition(name)?.defaultActive !== false);
      if (missing.length) child.setActiveToolsByName([...active, ...missing.map(tool => tool.name)]);
    },
  };
}
