import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { basename, join } from 'node:path';
import { getAgentDir, parseFrontmatter } from '@earendil-works/pi-coding-agent';
import type { AgentModel, Context, Profile, Settings } from './types.ts';

const flag = (value: unknown) => typeof value === 'boolean' ? value : undefined;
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
    maxConcurrent: integer('maxConcurrent', 1, 1024, 10),
    maxSubagentDepth: integer('maxSubagentDepth', 0, 16, 2),
    headlessWaitMinutes: integer('headlessWaitMinutes', 0, 1440, 0),
    widgetMode: get('widgetMode', v => v === 'all' || v === 'off' || v === 'background' ? v : undefined) ?? 'background',
    backgroundByDefault: get('backgroundByDefault', flag) ?? true,
    rememberAgents: get('rememberAgents', flag) ?? true,
    showModel: get('showModel', flag) ?? false,
    showCost: get('showCost', flag) ?? false,
    reportUsage: get('reportUsage', flag) ?? true,
  };
}

export const builtins = ['read', 'bash', 'edit', 'write', 'grep', 'find', 'ls'];
const exact = (id: unknown): id is string => typeof id === 'string' && /^[^/\s*?,]+(?:\/[^/\s*?,]+)+$/.test(id);
const fields = new Set(['name', 'description', 'enabled', 'model', 'thinking', 'tools', 'disallowed_tools', 'extensions',
  'skills', 'allowed_subagents', 'prompt_mode', 'persist_session', 'inherit_context', 'run_in_background', 'isolated']);

function parse(name: string, path: string, fm: Record<string, unknown>, body: string): Profile {
  // Never ignore a misspelled or retired permission field and grant the defaults instead.
  for (const key of Object.keys(fm)) if (!fields.has(key)) throw Error(`Unknown profile field: ${key}`);
  function bool(key: string) {
    if (key in fm && flag(fm[key]) === undefined) throw Error(`Expected boolean: ${key}`);
    return flag(fm[key]);
  }
  function list(key: string) {
    const value = fm[key];
    if (value === undefined) return;
    const items = typeof value === 'string' ? value.split(',').map(s => s.trim()) : value;
    if (!Array.isArray(items) || items.some(v => typeof v !== 'string' || !v.trim() || v !== v.trim() || /[*?]/.test(v)))
      throw Error(`Expected exact names: ${key}`);
    return items as string[];
  }
  const tools = list('tools'), denied = list('disallowed_tools');
  if (tools?.some(t => !builtins.includes(t) && t !== 'powershell')) throw Error('Expected built-in tool names');
  // A retired shorthand in a denylist must not become an ineffective literal.
  for (const t of denied ?? []) {
    const lower = t.toLowerCase();
    if (!/^[\w.-]+$/.test(t) || ['glob', 'multiedit', 'recall', 'memory_search'].includes(lower) ||
        (t !== lower && (builtins.includes(lower) || lower === 'powershell')) ||
        (t.startsWith('mcp__') && !t.slice(5).includes('__'))) throw Error(`Expected exact disallowed tool name: ${t}`);
  }
  const model = fm.model;
  if (model !== undefined && !exact(model) && !(Array.isArray(model) && model.length && model.every(exact)))
    throw Error('Expected a provider/model ID or non-empty list of IDs');
  if (fm.prompt_mode !== undefined && fm.prompt_mode !== 'append' && fm.prompt_mode !== 'replace') throw Error('Invalid prompt_mode');
  if (fm.thinking !== undefined && (typeof fm.thinking !== 'string' || !['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'].includes(fm.thinking)))
    throw Error('Invalid thinking level');
  return {
    name, path, prompt: body.trim(), enabled: bool('enabled') ?? true,
    description: typeof fm.description === 'string' ? fm.description : name, promptMode: fm.prompt_mode ?? 'replace',
    tools, disallowedTools: denied, extensions: bool('extensions') ?? true, skills: bool('skills') ?? true,
    allowedSubagents: fm.allowed_subagents === 'all' ? 'all' : list('allowed_subagents'),
    model: Array.isArray(model) ? [...new Set(model)] : model, thinking: fm.thinking as Profile['thinking'],
    persistSession: bool('persist_session'), inheritContext: bool('inherit_context'),
    runInBackground: bool('run_in_background'), isolated: bool('isolated'),
  };
}

export function profiles(cwd: string, trusted: boolean): Map<string, Profile> {
  const registry = new Map<string, Profile>();
  const roots = [getAgentDir()];
  if (trusted) roots.push(join(cwd, '.agents'), join(cwd, '.pi'));
  for (const root of roots) {
    const dir = join(root, 'agents');
    if (!existsSync(dir)) continue;
    for (const file of readdirSync(dir)) {
      if (!file.endsWith('.md')) continue;
      const path = join(dir, file);
      let name = basename(file, '.md'), text = '';
      try {
        if (!statSync(path).isFile()) throw Error('Not a regular file');
        text = readFileSync(path, 'utf8');
        if (/^\uFEFF?---/.test(text) && !/[\r\n]---/.test(text)) throw Error('Unclosed YAML header');
        const { frontmatter: fm, body } = parseFrontmatter<Record<string, unknown>>(text);
        if (!fm || typeof fm !== 'object' || Array.isArray(fm)) throw Error('Expected a YAML mapping');
        if (typeof fm.name === 'string') name = fm.name.trim();
        if (!name || name.includes(':') || ('name' in fm && typeof fm.name !== 'string')) throw Error('Invalid profile name');
        registry.set(name, parse(name, path, fm, body));
      } catch (error) {
        // A broken override still shadows the less restrictive profile below it.
        const line = text.split(/[\r\n]---/, 1)[0].match(/^[ \t]*["']?name["']?\s*:.*$/m)?.[0];
        if (line) try {
          const alias = parseFrontmatter(`---\n${line}\n---`).frontmatter.name;
          if (typeof alias === 'string' && alias.trim()) name = alias.trim();
        } catch { /* use filename */ }
        registry.set(name, { name, path, description: String(error), enabled: false, prompt: '' });
        console.warn(`Disabled agent profile ${path}: ${error}`);
      }
    }
  }
  if (!registry.size) registry.set('general-purpose', { name: 'general-purpose', allowedSubagents: 'all', promptMode: 'append',
    description: 'General-purpose research, code search and multi-step execution.', prompt: '' });
  return registry;
}

export function select(registry: Map<string, Profile>, name: string): Profile {
  const key = name.trim(), matches = registry.has(key) ? [key] : [...registry.keys()].filter(k => k.toLowerCase() === key.toLowerCase());
  const profile = matches.length === 1 && key ? registry.get(matches[0]) : undefined;
  if (profile && profile.enabled !== false) return profile;
  const available = [...registry.values()].filter(p => p.enabled !== false).map(p => p.name);
  throw Error(`Unknown or disabled agent type: "${key}". Available: ${available.join(', ') || '(none)'}.`);
}

export function choose(ctx: Context, p: Profile, requested?: string, resume?: Pick<AgentModel, 'provider' | 'id'>): AgentModel | undefined {
  const allowed = Array.isArray(p.model) ? p.model : undefined;
  const saved = resume && `${resume.provider}/${resume.id}`;
  const input = typeof p.model === 'string' ? p.model : saved ?? requested ?? allowed?.[0];
  if (allowed && (!input || !allowed.includes(input))) throw Error(`Model not allowed: "${input}". Allowed: ${allowed.join(', ')}.`);
  if (input === undefined) return ctx.model;
  if (saved && input !== saved) throw Error(`Model not allowed: "${saved}". Profile pinned to "${input}".`);
  if (!exact(input)) throw Error(`Expected an exact provider/model ID: "${input}".`);
  const provider = input.slice(0, input.indexOf('/')), id = input.slice(provider.length + 1);
  const available = ctx.modelRegistry.getAvailable?.();
  const listed = available?.find(m => m.provider === provider && m.id === id);
  const found = ctx.modelRegistry.find(provider, id);
  if (!found || found.provider !== provider || found.id !== id || (allowed && found.api === 'pi-virtual') ||
      ((available || allowed) && (!listed || listed.api !== found.api))) throw Error(`Model not found: "${input}".`);
  return found;
}

export function roster(profiles: Profile[]): string {
  return profiles.filter(p => p.enabled !== false).map(p => {
    const tools = (p.tools ?? builtins).filter(t => !p.disallowedTools?.includes(t));
    const names = builtins.every(t => tools.includes(t)) && !tools.includes('powershell') ? '*' : tools.join(',') || 'none';
    const parts = [`built-ins: ${names}`];
    if (p.isolated || p.extensions === false) parts.push('extensions: off');
    if (Array.isArray(p.model)) parts.push(`exact models (default first): ${p.model.join(' | ')}`);
    const pins = Object.entries({ model: typeof p.model === 'string' ? p.model : undefined, thinking: p.thinking,
      inherit_context: p.inheritContext, run_in_background: p.runInBackground, isolated: p.isolated })
      .filter(([, value]) => value !== undefined).map(([key, value]) => `${key}=${value}`);
    if (pins.length) parts.push(`pinned: ${pins.join(', ')}`);
    return `- ${p.name}: ${p.description} (${parts.join('; ')})`;
  }).join('\n');
}
