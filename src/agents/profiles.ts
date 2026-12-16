import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { basename, join, resolve, sep } from 'node:path';
import { DefaultPackageManager, getAgentDir, parseFrontmatter, SettingsManager } from '@earendil-works/pi-coding-agent';
import type { AgentModel, Context, Profile, Selection, Settings } from './types.ts';

const string = (value: unknown) => typeof value === 'string' ? value : undefined;
const flag = (value: unknown) => typeof value === 'boolean' ? value : undefined;
const oneOf = <T extends string>(value: unknown, ...choices: T[]) => choices.find(choice => value === choice);
const strings = (value: unknown): value is string[] => Array.isArray(value) && value.every(v => typeof v === 'string');

function json(path: string): Record<string, unknown> {
  try { return JSON.parse(readFileSync(path, 'utf8')) ?? {}; }
  catch (error) {
    if (existsSync(path)) console.warn(`[pi-subagents] Ignoring malformed settings at ${path}: ${error}`);
    return {};
  }
}

export function settings(cwd: string, trusted: boolean): Settings {
  const global = json(join(getAgentDir(), 'subagents.json'));
  const project = trusted ? json(join(cwd, '.pi', 'subagents.json')) : {};
  // Validate each layer independently: a typo must not erase a valid global limit.
  const get = <T>(key: keyof Settings, parse: (value: unknown) => T) => parse(project[key]) ?? parse(global[key]);
  const integer = (key: keyof Settings, min: number, max: number, fallback: number) => get(key, value =>
    typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max ? value : undefined) ?? fallback;
  return {
    maxConcurrent: integer('maxConcurrent', 1, 1024, 10),
    maxConcurrentForeground: integer('maxConcurrentForeground', 0, 1024, 0),
    maxConcurrentNested: integer('maxConcurrentNested', 0, 1024, 10),
    maxSubagentDepth: integer('maxSubagentDepth', 0, 16, 2),
    defaultMaxTurns: integer('defaultMaxTurns', 0, 10_000, 0),
    graceTurns: integer('graceTurns', 0, 1000, 0),
    headlessWaitMinutes: integer('headlessWaitMinutes', 0, 1440, 0),
    defaultJoinMode: get('defaultJoinMode', v => v === 'smart' ? 'async' : oneOf(v, 'async', 'group')) ?? 'async',
    sessionLayout: get('sessionLayout', v => oneOf(v, 'flat', 'per-parent')) ?? 'per-parent',
    toolDescriptionMode: get('toolDescriptionMode', v => oneOf(v, 'custom', 'full')) ?? 'full',
    cacheRetention: get('cacheRetention', v => oneOf(v, 'short', 'long', 'none', 'inherit')) ?? 'inherit',
    widgetMode: get('widgetMode', v => oneOf(v, 'off', 'all', 'background')) ?? 'background',
    agentMentions: get('agentMentions', v => v === false ? 'off' : v === true || v === 'model' ? 'direct'
      : oneOf(v, 'off', 'direct')) ?? 'direct',
    fallbackSubagent: get('fallbackSubagent', v => v === false ? 'none' : string(v)?.trim() || undefined),
    packageAgents: get('packageAgents', v => {
      const names = typeof v === 'string' ? [v] : v;
      return Array.isArray(names) ? names.flatMap(name => string(name)?.trim() || []) : flag(v);
    }),
    backgroundByDefault: get('backgroundByDefault', flag) ?? true,
    worktreeIsolation: get('worktreeIsolation', flag) ?? true,
    rememberAgents: get('rememberAgents', flag) ?? true,
    fleetView: get('fleetView', flag) ?? true,
    disableDefaultAgents: get('disableDefaultAgents', flag) ?? false,
    strictAgentFiles: get('strictAgentFiles', flag) ?? false,
    scopeModels: get('scopeModels', flag) ?? false,
    showModel: get('showModel', flag) ?? false,
    showCost: get('showCost', flag) ?? false,
    reportUsage: get('reportUsage', flag) ?? true,
  };
}

function markdown(dir: string): string[] {
  try { return readdirSync(dir).filter(file => file.endsWith('.md')).map(file => join(dir, file)); }
  catch { return []; }
}

function declaration(value: unknown) {
  const entries = value && typeof value === 'object' && 'agents' in value ? value.agents : value;
  return strings(entries) ? entries : undefined;
}

function realPath(path: string) {
  try { return realpathSync(path); } catch { return undefined; }
}

// Only inspect installed resources. Pi resolves local, git and npm paths with project trust applied.
function packageFiles(cwd: string, projectTrusted: boolean, gate: Selection = true) {
  if (!gate || Array.isArray(gate) && !gate.length) return [];
  const agentDir = getAgentDir();
  const settingsManager = SettingsManager.create(cwd, agentDir, { projectTrusted });
  const manager = new DefaultPackageManager({ cwd, agentDir, settingsManager });
  const seen = new Set<string>();
  const files = new Map<string, string>();
  const explicit = new Map<string, string>();
  for (const { source, installedPath } of manager.listConfiguredPackages()) {
    const root = installedPath && realPath(installedPath);
    if (!root || seen.has(root)) continue;
    const manifest = json(join(root, 'package.json'));
    const pi = manifest.pi;
    const nested = pi && typeof pi === 'object' && 'subagents' in pi ? pi.subagents : undefined;
    const entries = declaration(nested) ?? declaration(manifest['pi-subagents']);
    if (!entries) continue;
    const name = string(manifest.name)?.toLowerCase();
    const aliases = [source.toLowerCase(), name, name?.split('/').at(-1)];
    if (Array.isArray(gate) && !gate.some(item => aliases.includes(item.trim().toLowerCase()))) continue;
    seen.add(root);
    const excluded = new Set<string>();
    const included = new Map<string, string>();
    for (const entry of entries) {
      const path = resolve(root, entry.replace(/^!/, ''));
      const real = realPath(path);
      if (!real?.startsWith(root + sep)) continue;
      if (entry.startsWith('!')) excluded.add(real);
      else included.set(real, path);
    }
    for (const [real, path] of included) {
      if (excluded.has(real)) continue;
      if (statSync(real, { throwIfNoEntry: false })?.isDirectory()) {
        for (const file of markdown(path)) {
          const target = realPath(file);
          if (target?.startsWith(root + sep) && !excluded.has(target)) files.set(target, file);
        }
      } else if (path.endsWith('.md')) explicit.set(real, path);
    }
  }
  // Individually declared files take precedence over directory scans. Keep the declared filename for unnamed agents.
  for (const target of explicit.keys()) files.delete(target);
  return [...files.values(), ...explicit.values()];
}

const builtins = ['read', 'bash', 'edit', 'write', 'grep', 'find', 'ls'];
function tool(name: string) {
  const lower = name.toLowerCase();
  if (lower === 'glob') return 'find';
  if (lower === 'multiedit') return 'edit';
  return builtins.includes(lower) || lower === 'powershell' ? lower : name;
}

function list(value: unknown) {
  const items = String(value ?? '').split(',').map(item => item.trim()).filter(Boolean);
  return items.length && items.join() !== 'none' ? items : undefined;
}
const wildcard = (name: string) => name === '*' || name.toLowerCase() === 'all';
const inherit = (value: unknown) => value == null ? true : flag(value) ?? list(value) ?? false;

// An invalid policy is a deny-all list, never an omitted pin or a reason to expose a shadowed agent.
function policy(value: unknown): Profile['model'] {
  if (value === undefined) return;
  if (typeof value === 'string' && value && value === value.trim() && !/[*?]/.test(value)) return value;
  if (strings(value) && value.every(id => /^[^/\s*?,]+(?:\/[^/\s*?,]+)+$/.test(id))) return [...new Set(value)];
  return [];
}

function parse(path: string, fm: Record<string, unknown>, body: string): Profile {
  const name = string(fm.name)?.trim() || basename(path, '.md');
  const children = fm.allowed_subagents === false ? undefined : list(fm.allowed_subagents);
  return {
    name, path, prompt: body.trim(), enabled: fm.enabled !== false, color: string(fm.color),
    description: string(fm.description) ?? name, promptMode: fm.prompt_mode === 'append' ? 'append' : 'replace',
    tools: fm.tools == null ? undefined : list(fm.tools) ?? [],
    disallowedTools: list(fm.disallowed_tools ?? fm.disallowedTools),
    extensions: inherit(fm.extensions ?? fm.inherit_extensions), excludeExtensions: list(fm.exclude_extensions),
    skills: inherit(fm.skills ?? fm.inherit_skills),
    allowedSubagents: fm.allowed_subagents === true || children?.some(wildcard) ? 'all' : children,
    model: policy(fm.model), thinking: string(fm.thinking) as Profile['thinking'],
    maxTurns: typeof fm.max_turns === 'number' && fm.max_turns >= 0 ? fm.max_turns : undefined,
    persistSession: flag(fm.persist_session), sessionDir: string(fm.session_dir),
    inheritContext: flag(fm.inherit_context), runInBackground: flag(fm.run_in_background), isolated: flag(fm.isolated),
    cacheRetention: oneOf(fm.cache_retention, 'none', 'short', 'long'),
    isolation: fm.isolation === false || oneOf(fm.isolation, 'none', 'no') ? 'off' : oneOf(fm.isolation, 'off', 'worktree'),
  };
}

let lastWarnings = new Set<string>();
export function profiles(cwd: string, opts: Settings, trusted: boolean, strict = false): Map<string, Profile> {
  const registry = new Map<string, Profile>();
  if (!opts.disableDefaultAgents) {
    const name = 'general-purpose';
    registry.set(name, { name, extensions: true, skills: true, allowedSubagents: 'all', promptMode: 'append',
      description: 'General-purpose research, code search and multi-step execution.', prompt: '' });
  }
  const warnings = new Set<string>();
  function warn(message: string) {
    if (!lastWarnings.has(message) && !warnings.has(message)) console.warn(`[pi-subagents] ${message}`);
    warnings.add(message);
  }
  function load(path: string, packaged: boolean) {
    let content = '';
    let profile: Profile;
    try {
      const stat = statSync(path);
      if (!stat.isFile() || packaged && stat.size > 1_048_576) throw new Error('Not a regular file or over size limit');
      content = readFileSync(path, 'utf8');
      const { frontmatter, body } = parseFrontmatter<Record<string, unknown>>(content);
      const unclosed = /^\uFEFF?---/.test(content) && !/[\r\n]---/.test(content);
      if (unclosed || Array.isArray(frontmatter) || typeof frontmatter !== 'object') {
        throw new Error('Expected a closed YAML frontmatter mapping.');
      }
      profile = parse(path, frontmatter, body);
    } catch (error) {
      if (strict && !packaged) throw new Error(`${path}: ${error}`);
      const header = content.split(/[\r\n]---/, 1)[0];
      if (!/\bmodel["']?\s*:/.test(header)) {
        warn(`Skipping ${packaged ? 'package ' : ''}agent file ${path}: ${error}`);
        const other = registry.get(basename(path, '.md'));
        if (other?.path && other.enabled !== false) warn(`Agent "${other.name}" now loads from ${other.path} instead`);
        return;
      }
      warn(`Invalid model policy in agent file ${path}: ${error}`);
      const line = header.match(/^[ \t]*["']?name["']?\s*:.*$/m)?.[0];
      let name: unknown;
      try { if (line) name = parseFrontmatter(`---\n${line}\n---`).frontmatter.name; } catch { /* use filename */ }
      profile = parse(path, { name, model: [] }, '');
    }
    if (profile.name.includes(':')) return warn(`Skipping agent file ${path}: ":" is reserved in name "${profile.name}".`);
    registry.set(profile.name, profile);
  }
  try { for (const path of packageFiles(cwd, trusted, opts.packageAgents)) load(path, true); }
  catch (error) { warn(`Cannot discover package agents: ${error}`); }
  const dirs = [getAgentDir()];
  if (trusted) dirs.push(join(cwd, '.agents'), join(cwd, '.pi'));
  for (const dir of dirs) {
    for (const path of markdown(join(dir, 'agents'))) load(path, false);
  }
  lastWarnings = warnings;
  return registry;
}

export function select(registry: Map<string, Profile>, name: string, fallback?: string): Profile {
  function lookup(key: string) {
    const matches = registry.has(key) ? [key] : [...registry.keys()].filter(k => k.toLowerCase() === key.toLowerCase());
    const profile = matches.length === 1 && key ? registry.get(matches[0]) : undefined;
    return profile?.enabled === false ? undefined : profile;
  }
  const raw = string(name)?.trim() ?? '';
  const target = fallback?.trim();
  const useFallback = target && target.toLowerCase() !== 'none';
  const profile = lookup(raw) ?? (useFallback ? lookup(target) : undefined);
  if (profile) return profile;
  const available = [...registry.values()].filter(p => p.enabled !== false).map(p => p.name);
  let reason = raw ? `Unknown or disabled agent type: "${raw}".` : 'No agent type given.';
  if (useFallback) reason += ` The configured fallbackSubagent "${target}" is itself unknown or disabled.`;
  throw new Error(`${reason} Available: ${available.join(', ') || '(none)'}.`);
}

type ModelId = { provider: string; id: string };
const fullId = (model: ModelId) => `${model.provider}/${model.id}`;

function resolveModel(registry: Context['modelRegistry'], input: string, listed: boolean, available?: AgentModel[]) {
  const query = string(input) ?? '';
  const missing = new Error(`Model not found: "${input}".`);
  if (!query || /[*?]/.test(query) || (listed && !available)) throw missing;
  const slash = query.indexOf('/');
  let candidate: ModelId;
  if (slash >= 0) {
    const provider = query.slice(0, slash);
    const id = query.slice(slash + 1);
    if (!provider || !id || (available && !available.some(m => m.provider === provider && m.id === id))) throw missing;
    candidate = { provider, id };
  } else {
    if (listed) throw missing;
    const matches = (available ?? registry.getAll()).filter(m => m.id === query);
    if (!matches.length) throw missing;
    if (matches.length > 1) throw new Error(`Ambiguous model "${input}": ${matches.map(fullId).sort().join(', ')}.`);
    candidate = matches[0];
  }
  const model = registry.find(candidate.provider, candidate.id);
  if (!model || model.provider !== candidate.provider || model.id !== candidate.id) throw missing;
  if (listed && model.api === 'pi-virtual') throw missing; // routers can dispatch outside an exact allowlist
  return model;
}

function enabledModels(cwd: string, trusted: boolean) {
  const project = trusted ? json(join(cwd, '.pi', 'settings.json')).enabledModels : undefined;
  const scope = Array.isArray(project) ? project : json(join(getAgentDir(), 'settings.json')).enabledModels;
  return new Set<string>(Array.isArray(scope) ? scope.filter(v => typeof v === 'string' && v.includes('/') && !/[*?]/.test(v)) : []);
}

export function choose(
  ctx: Context, p: Profile, requested: string | undefined, opts: Settings, resume?: ModelId, config = ctx,
): AgentModel | undefined {
  const policyModel = policy(p.model);
  const allowed = Array.isArray(policyModel) ? policyModel : undefined;
  const pin = string(policyModel);
  const request = resume ? fullId(resume) : requested;
  const input = pin ?? (request !== undefined ? request : allowed?.[0]);
  if (allowed && !allowed.length) throw new Error('Invalid model list: expected one or more exact provider/model IDs.');
  if (allowed && (!input || !allowed.includes(input))) {
    throw new Error(`Model not allowed: "${input}". Allowed: ${allowed.join(', ')}.`);
  }
  if (input === undefined && (!opts.scopeModels || !ctx.model)) return ctx.model;
  const available = ctx.modelRegistry.getAvailable?.();
  const model = input === undefined ? ctx.model : resolveModel(ctx.modelRegistry, input, !!allowed, available);
  if (resume && (model?.provider !== resume.provider || model.id !== resume.id)) {
    throw new Error(`Model not allowed: "${fullId(resume)}". Profile pinned to "${pin}".`);
  }
  if (!opts.scopeModels || !model) return model;
  // Model policy belongs to the project that configured the agent, even when
  // the caller is a nested session in a separate, untrusted checkout.
  const enabled = enabledModels(config.cwd, config.isProjectTrusted());
  if (enabled.size && !enabled.has(fullId(model))) {
    // Scope restricts caller choices, not a user's pin, authored default or inherited model.
    const explicit = resume ? !allowed || input !== allowed[0] : requested !== undefined;
    if (!pin && explicit) {
      const list = [...enabled].sort().join('\n  ');
      throw new Error(`Model not in scope: "${input}".\n\nAllowed models (from enabledModels):\n  ${list}`);
    }
    ctx.ui.notify(`Agent "${p.name}" using out-of-scope model "${input ?? fullId(model)}"`, 'warning');
  }
  return model;
}

export function roster(profiles: Profile[]): string {
  return profiles.filter(p => p.enabled !== false).map(p => {
    const entries = p.tools ?? builtins;
    const tools = new Set(entries.some(wildcard) ? builtins : []);
    for (const item of entries) {
      if (!wildcard(item) && !item.startsWith('ext:') && !item.startsWith('mcp__')) tools.add(tool(item));
    }
    for (const denied of p.disallowedTools ?? []) tools.delete(tool(denied));
    const names = builtins.every(t => tools.has(t)) ? '*' : [...tools].join(',') || 'none';
    const parts = [`built-ins: ${names}`];
    if (p.isolated || p.extensions === false) parts.push('extensions: off');
    if (Array.isArray(p.model)) parts.push(p.model.length
      ? `exact models (default first): ${p.model.join(' | ')}` : 'invalid model list — cannot run');
    const pins = Object.entries({ model: string(p.model), thinking: p.thinking, inherit_context: p.inheritContext,
      run_in_background: p.runInBackground, isolated: p.isolated, isolation: p.isolation })
      .filter(([, value]) => value !== undefined).map(([key, value]) => `${key}=${value}`);
    if (pins.length) parts.push(`pinned: ${pins.join(', ')}`);
    return `- ${p.name}: ${p.description} (${parts.join('; ')})`;
  }).join('\n');
}
