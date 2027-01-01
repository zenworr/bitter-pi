import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { basename, join } from 'node:path';
import { getAgentDir, parseFrontmatter } from '@earendil-works/pi-coding-agent';
import { builtins } from '../shared/execution.ts';
import { flag } from '../shared/settings.ts';
import type { AgentModel, Context, Profile } from './types.ts';

export { settings } from '../shared/settings.ts';

export { builtins };
const exact = (id: unknown): id is string => typeof id === 'string' && /^[^/\s*?,]+(?:\/[^/\s*?,]+)+$/.test(id);
const fields = new Set(['name', 'description', 'enabled', 'model', 'thinking', 'tools', 'disallowed_tools', 'extensions',
  'skills', 'allowed_subagents', 'prompt_mode', 'persist_session', 'inherit_context', 'isolated']);
const retired = new Set([
  'Agent', 'get_subagent_result', 'stop_subagent', 'steer_subagent', 'subagent_history_file', 'parent_history_file',
  'background_run', 'background_watch', 'background_list', 'background_read', 'background_cancel', 'history_file', 'global_history_file',
  'agent', 'agent_history', 'parent_history', 'agent_result', 'agent_steer', 'agent_stop', 'job_cancel', 'job_list', 'job_read', 'job_watch',
]);

function parse(name: string, path: string, fm: Record<string, unknown>, body: string): Profile {
  // Never ignore a misspelled or retired permission field and grant the defaults instead.
  for (const key of Object.keys(fm)) if (!fields.has(key)) throw Error(`Unknown profile field: ${key}`);
  function bool(key: string) {
    if (key in fm && flag(fm[key]) === undefined) throw Error(`Profile field ${key} must be true or false`);
    return flag(fm[key]);
  }
  function list(key: string) {
    const value = fm[key];
    if (value === undefined) return;
    const items = typeof value === 'string' ? value.split(',').map(s => s.trim()) : value;
    if (!Array.isArray(items) || items.some(v => typeof v !== 'string' || !v.trim() || v !== v.trim() || /[*?]/.test(v)))
      throw Error(`Profile field ${key} must list exact names without * or ?`);
    return items as string[];
  }
  const tools = list('tools'), denied = list('disallowed_tools');
  if (tools?.some(t => !builtins.includes(t) && t !== 'powershell')) throw Error(`Profile field tools can only list built-in tools: ${builtins.join(', ')}, powershell`);
  // A retired shorthand in a denylist must not become an ineffective literal.
  for (const t of denied ?? []) {
    const lower = t.toLowerCase();
    if (!/^[\w.-]+$/.test(t) || retired.has(t) || ['glob', 'multiedit', 'recall', 'memory_search'].includes(lower) ||
        (t !== lower && (builtins.includes(lower) || lower === 'powershell')) ||
        (t.startsWith('mcp__') && !t.slice(5).includes('__'))) throw Error(`Profile field disallowed_tools needs a current, exact tool name instead of: ${t}`);
  }
  const model = fm.model;
  if (model !== undefined && !exact(model) && !(Array.isArray(model) && model.length && model.every(exact)))
    throw Error('Profile field model must be a provider/model ID or a non-empty list of them');
  if (fm.prompt_mode !== undefined && fm.prompt_mode !== 'append' && fm.prompt_mode !== 'replace') throw Error('Profile field prompt_mode must be append or replace');
  if (fm.thinking !== undefined && (typeof fm.thinking !== 'string' || !['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'].includes(fm.thinking)))
    throw Error('Profile field thinking must be off, minimal, low, medium, high, xhigh or max');
  return {
    name, path, prompt: body.trim(), enabled: bool('enabled') ?? true,
    description: typeof fm.description === 'string' ? fm.description : name, promptMode: fm.prompt_mode ?? 'replace',
    tools, disallowedTools: denied, extensions: bool('extensions') ?? true, skills: bool('skills') ?? true,
    allowedSubagents: fm.allowed_subagents === 'all' ? 'all' : list('allowed_subagents'),
    model: Array.isArray(model) ? [...new Set(model)] : model, thinking: fm.thinking as Profile['thinking'],
    persistSession: bool('persist_session'), inheritContext: bool('inherit_context'),
    isolated: bool('isolated'),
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
        if (/^\uFEFF?---/.test(text) && !/[\r\n]---/.test(text)) throw Error('The YAML header is missing its closing --- line');
        const { frontmatter: fm, body } = parseFrontmatter<Record<string, unknown>>(text);
        if (!fm || typeof fm !== 'object' || Array.isArray(fm)) throw Error('The YAML header must contain field: value lines');
        if (typeof fm.name === 'string') name = fm.name.trim();
        if (!name || name.includes(':') || ('name' in fm && typeof fm.name !== 'string')) throw Error('The profile name must be non-empty text without a colon');
        registry.set(name, parse(name, path, fm, body));
      } catch (error) {
        // A broken override still shadows the less restrictive profile below it.
        const line = text.split(/[\r\n]---/, 1)[0].match(/^[ \t]*["']?name["']?\s*:.*$/m)?.[0];
        if (line) try {
          const alias = parseFrontmatter(`---\n${line}\n---`).frontmatter.name;
          if (typeof alias === 'string' && alias.trim()) name = alias.trim();
        } catch { /* use filename */ }
        registry.set(name, { name, path, description: String(error), enabled: false, prompt: '' });
        console.warn(`Agent profile disabled: ${path}. ${error}`);
      }
    }
  }
  if (!registry.size) registry.set('general-purpose', { name: 'general-purpose', allowedSubagents: 'all', promptMode: 'append',
    description: 'General-purpose research, code search and multi-step execution.', prompt: '' });
  return registry;
}

function match(registry: ReadonlyMap<string, Profile>, name: string) {
  const key = name.trim();
  if (!key) return;
  let profile = registry.get(key);
  if (!profile) {
    const alias = key.toLowerCase();
    for (const [candidate, value] of registry) {
      if (candidate.toLowerCase() !== alias) continue;
      if (profile) return; // Ambiguous even if one of the profiles is disabled.
      profile = value;
    }
  }
  return profile?.enabled === false ? undefined : profile;
}

// A case-insensitive alias is legal only when unambiguous. Advertise the
// same profiles that nested launches may actually select.
export function permitted(registry: ReadonlyMap<string, Profile>, allowed: Profile['allowedSubagents']) {
  if (allowed === 'all') return () => true;
  const selected = new Set(allowed?.map(name => match(registry, name)));
  return (p: Profile) => selected.has(p);
}

export function select(registry: ReadonlyMap<string, Profile>, name: string): Profile {
  const profile = match(registry, name);
  if (profile) return profile;
  const available = [...registry.values()].filter(p => p.enabled !== false).map(p => p.name);
  throw Error(`Unknown or disabled agent type: "${name.trim()}". Enabled profiles: ${available.join(', ') || '(none)'}.`);
}

export class UnlistedModel extends Error {
  constructor(readonly registry: Context['modelRegistry'], readonly model: AgentModel) {
    super(`Model not available: "${model.provider}/${model.id}". Check provider sign-in and model access.`);
  }
}

export function choose(ctx: Context, p: Profile, requested?: string, resume?: Pick<AgentModel, 'provider' | 'id'>,
    checked?: AgentModel): AgentModel | undefined {
  const allowed = Array.isArray(p.model) ? p.model : undefined;
  const saved = resume && `${resume.provider}/${resume.id}`;
  const input = typeof p.model === 'string' ? p.model : saved ?? requested ?? allowed?.[0];
  if (allowed && (!input || !allowed.includes(input))) throw Error(`Model not allowed: "${input}". Allowed: ${allowed.join(', ')}.`);
  if (checked && input !== `${checked.provider}/${checked.id}`) throw Error('Agent model changed during the availability check.');
  if (input === undefined) return ctx.model;
  if (saved && input !== saved) throw Error(`Model not allowed: "${saved}". Profile pinned to "${input}".`);
  if (!exact(input)) throw Error(`Expected an exact provider/model ID: "${input}".`);
  const provider = input.slice(0, input.indexOf('/')), id = input.slice(provider.length + 1);
  const found = ctx.modelRegistry.find(provider, id);
  if (!found || found.provider !== provider || found.id !== id) throw Error(`Model not found: "${input}".`);
  if (allowed && found.api === 'pi-virtual') throw Error(`Virtual model not allowed in a model list: "${input}".`);
  const listed = checked ?? ctx.modelRegistry.getAvailable().find(m => m.provider === provider && m.id === id);
  if (!listed) throw new UnlistedModel(ctx.modelRegistry, found);
  if (listed.api !== found.api) throw Error(`Model API mismatch: "${input}".`);
  return found;
}

export function roster(profiles: Profile[]) {
  return profiles.filter(p => p.enabled !== false).map(p => {
    const denied = p.disallowedTools?.filter(t => builtins.includes(t) || t === 'powershell');
    const parts = [p.tools === undefined
      ? `built-ins: inherited${denied?.length ? ' except ' + denied.join(',') : ''}`
      : `pinned built-ins: ${p.tools.filter(t => !denied?.includes(t)).join(',') || 'none'}`];
    if (p.promptMode === 'append') parts.push('inherits project instructions');
    if (p.isolated || p.extensions === false) parts.push('extensions: off');
    if (Array.isArray(p.model)) parts.push(`exact models (default first): ${p.model.join(' | ')}`);
    const pins = Object.entries({ model: typeof p.model === 'string' ? p.model : undefined, thinking: p.thinking,
      inherit_context: p.inheritContext, isolated: p.isolated })
      .filter(([, value]) => value !== undefined).map(([key, value]) => `${key}=${value}`);
    if (pins.length) parts.push(`pinned: ${pins.join(', ')}`);
    return `- ${p.name}: ${p.description} (${parts.join('; ')})`;
  });
}
