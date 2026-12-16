import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Agents } from '../../src/agents/agents.ts';
import { controls } from '../../src/agents/controls.ts';
import { choose, profiles, roster, select, settings } from '../../src/agents/profiles.ts';
import type { Context, Profile, Settings } from '../../src/agents/types.ts';

let cwd: string, agentDir: string, opts: Settings;
const fast = { provider: 'local', id: 'org/fast', name: 'Fast 2' };
const other = { provider: 'local', id: 'other:free', name: 'Other' };
const mirror = { ...fast, provider: 'gateway' };
const models = [fast, other, mirror];
const ids = ['local/org/fast', 'local/other:free'];
const audit: Profile = { name: 'audit', description: 'Check. Report.', prompt: '' };

function context(available = models, trusted = true) {
  const modelRegistry = {
    getAvailable: () => available, getAll: () => models,
    find: (provider: string, id: string) => models.find(m => m.provider === provider && m.id === id),
  };
  return { cwd, isProjectTrusted: () => trusted, model: mirror, modelRegistry, ui: { notify: vi.fn() } } as unknown as Context;
}
function write(path: string, content: unknown) {
  const file = join(cwd, path);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, typeof content === 'string' ? content : JSON.stringify(content));
  return file;
}
const agent = (fields: string, name = 'review', dir = '.pi') =>
  write(`${dir}/agents/${name}.md`, `---\n${fields}\n---\nDo the work.\n`);
const trustedSettings = () => settings(cwd, true);
const load = (trusted = true, strict = false) => profiles(cwd, opts, trusted, strict);
const silent = () => vi.spyOn(console, 'warn').mockImplementation(() => {});

beforeEach(() => {
  cwd = mkdtempSync(join(import.meta.dirname, '.profiles-'));
  agentDir = join(cwd, 'home');
  vi.stubEnv('HOME', agentDir);
  vi.stubEnv('PI_CODING_AGENT_DIR', agentDir);
  opts = trustedSettings();
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(cwd, { force: true, recursive: true });
});

describe('effective settings', () => {
  it('returns a fresh serializable view, validating project values before overriding user settings', () => {
    expect(opts).toMatchObject({ maxConcurrent: 10, maxConcurrentForeground: 0, maxConcurrentNested: 10,
      maxSubagentDepth: 2, defaultMaxTurns: 0, graceTurns: 0, headlessWaitMinutes: 0, defaultJoinMode: 'async',
      backgroundByDefault: true, worktreeIsolation: true, rememberAgents: true, sessionLayout: 'per-parent',
      disableDefaultAgents: false, strictAgentFiles: false, agentMentions: 'direct', fleetView: true,
      widgetMode: 'background', showModel: false, showCost: false, reportUsage: true, scopeModels: false,
      cacheRetention: 'inherit', toolDescriptionMode: 'full' });
    write('home/subagents.json', { maxConcurrent: 1, graceTurns: 2, defaultJoinMode: 'group',
      backgroundByDefault: false, sessionLayout: 'flat', agentMentions: false, packageAgents: '  Team ' });
    write('.pi/subagents.json', { maxConcurrent: 0, maxConcurrentNested: 0, maxConcurrentForeground: 1024,
      maxSubagentDepth: 17, defaultMaxTurns: 0.5, graceTurns: -1, headlessWaitMinutes: 1441,
      defaultJoinMode: 'bad', backgroundByDefault: 'true', showCost: true, fleetView: false,
      packageAgents: [null, 8, '', ' team '], fallbackSubagent: false, extra: true });
    const view = JSON.parse(JSON.stringify(trustedSettings()));
    expect(view).toEqual({ ...opts, maxConcurrent: 1, maxConcurrentNested: 0, maxConcurrentForeground: 1024,
      graceTurns: 2, defaultJoinMode: 'group', backgroundByDefault: false, sessionLayout: 'flat',
      agentMentions: 'off', packageAgents: ['team'], fallbackSubagent: 'none', showCost: true, fleetView: false });
    write('.pi/subagents.json', { agentMentions: 'model', fallbackSubagent: ' Plan ' });
    expect(trustedSettings()).toMatchObject({ agentMentions: 'direct', fallbackSubagent: 'Plan', packageAgents: ['Team'] });
  });

  it('keeps global settings and profiles until Pi trusts the project', () => {
    write('home/subagents.json', { scopeModels: true });
    write('.pi/subagents.json', { scopeModels: false, disableDefaultAgents: true });
    agent('description: user', 'review', 'home');
    agent('description: workspace', 'review', '.agents');
    agent('description: local', 'plan');
    opts = settings(cwd, false);
    expect(opts.scopeModels).toBe(true);
    const registry = load(false);
    expect([...registry.keys()]).toEqual(['general-purpose', 'review']);
    expect(registry.get('review')?.description).toBe('user');
    opts = settings(cwd, true);
    expect(opts.scopeModels).toBe(false);
    expect([...load().keys()]).toEqual(['review', 'plan']);
  });

  it('resolves custom agent tool descriptions only from trusted sources, including before session_start', () => {
    write('home/subagents.json', { toolDescriptionMode: 'custom' });
    write('home/agent-tool-description.md', 'Global template');
    write('.pi/agent-tool-description.md', 'Project template');
    const app = new Agents({} as Agents['pi']);
    app.cwd = cwd;
    expect(controls(app)[0].description).toBe('Global template');
    app.ctx = context(models, false);
    expect(controls(app)[0].description).toBe('Global template');
    app.ctx = context();
    expect(controls(app)[0].description).toBe('Project template');
  });

  it('honors global and project usage opt-outs and ignores invalid project overrides', () => {
    write('home/subagents.json', { reportUsage: false });
    expect(trustedSettings().reportUsage).toBe(false);
    write('.pi/subagents.json', { reportUsage: 'true' });
    expect(trustedSettings().reportUsage).toBe(false);
    write('.pi/subagents.json', { reportUsage: true });
    expect(trustedSettings().reportUsage).toBe(true);
    write('home/subagents.json', { reportUsage: true });
    write('.pi/subagents.json', { reportUsage: false });
    expect(trustedSettings().reportUsage).toBe(false);
  });

  it('maps legacy smart joins to async even over a global group setting and keeps custom descriptions', () => {
    write('home/subagents.json', { defaultJoinMode: 'group', toolDescriptionMode: 'custom' });
    write('.pi/subagents.json', { defaultJoinMode: 'smart' });
    expect(trustedSettings()).toMatchObject({ defaultJoinMode: 'async', toolDescriptionMode: 'custom' });
  });

  it('isolates malformed settings and reports the path', () => {
    const warn = silent();
    write('home/subagents.json', { scopeModels: true });
    const broken = write('.pi/subagents.json', '{');
    expect(trustedSettings().scopeModels).toBe(true);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining(broken));
  });
});

describe('profile discovery and dispatch', () => {
  it('ships only general-purpose, with nesting and no implicit model or delivery pins', () => {
    const registry = load();
    expect([...registry.keys()]).toEqual(['general-purpose']);
    const general = select(registry, ' GENERAL-PURPOSE ');
    expect(general).toMatchObject({ name: 'general-purpose', allowedSubagents: 'all', promptMode: 'append' });
    expect(general.tools).toBeUndefined();
    expect(general.model).toBeUndefined();
    expect(general.runInBackground).toBeUndefined();
    expect(load().get('general-purpose')).not.toBe(general);
    opts.disableDefaultAgents = true;
    expect(() => select(load(), 'missing')).toThrow('Available: (none)');
  });

  it('rejects unknown and disabled types unless a fallback is configured', () => {
    agent('enabled: false', 'retired');
    const registry = load();
    for (const name of ['missing', 'retired']) {
      expect(() => select(registry, name)).toThrow('Unknown or disabled');
      expect(select(registry, name, ' General-Purpose ')).toBe(registry.get('general-purpose'));
      expect(() => select(registry, name, 'retired')).toThrow('fallbackSubagent');
    }
  });

  it('applies file precedence, retained disables, exact names and ambiguity to both lookup and fallback', () => {
    agent('name: Audit\ndescription: user', 'global', 'home');
    agent('name: Audit\ndescription: workspace', 'shared', '.agents');
    expect(load().get('Audit')?.description).toBe('workspace');
    const path = agent('name: Audit\ndescription: local');
    agent('name: audit', 'duplicate');
    agent('enabled: false', 'general-purpose');
    const registry = load();
    expect(select(registry, 'Audit')).toMatchObject({ path, description: 'local' });
    expect(select(registry, 'audit').name).toBe('audit');
    expect(select(registry, 'AUDIT', ' audit ').name).toBe('audit');
    expect(() => select(registry, 'AUDIT', ' NONE ')).toThrow('Unknown or disabled');
    expect(() => select(registry, 'missing', 'AUDIT')).toThrow('fallbackSubagent');
    expect(() => select(registry, 'missing')).toThrow('Available: Audit, audit');
    expect(() => select(registry, 'general-purpose')).toThrow('disabled');
    expect(roster([...registry.values()])).not.toContain('general-purpose');
    agent('enabled: true', 'general-purpose');
    expect(select(load(), 'general-purpose').allowedSubagents).toBeUndefined();
  });

  it('normalizes YAML fields and preserves false, zero, extension-only tools, and raw selectors', () => {
    const path = agent(`name: ' Code Reviewer '
color: blue
tools: [Read, Glob, MultiEdit, LS, ext:git, mcp__a, mcp__b__list*, weird]
disallowedTools: Glob, Read
inherit_extensions: alpha, beta
exclude_extensions: [beta]
inherit_skills: false
allowed_subagents: Plan, Explore
thinking: max
max_turns: 0
prompt_mode: append
persist_session: false
session_dir: .state
inherit_context: true
run_in_background: false
isolated: false
isolation: no
memory: local
cache_retention: long`);
    const reviewer = load().get('Code Reviewer');
    expect(reviewer).not.toHaveProperty('memory');
    expect(reviewer).toMatchObject({ path, description: 'Code Reviewer', color: 'blue',
      prompt: 'Do the work.', tools: ['Read', 'Glob', 'MultiEdit', 'LS', 'ext:git', 'mcp__a', 'mcp__b__list*', 'weird'],
      disallowedTools: ['Glob', 'Read'], extensions: ['alpha', 'beta'], excludeExtensions: ['beta'],
      skills: false, allowedSubagents: ['Plan', 'Explore'], thinking: 'max', maxTurns: 0, promptMode: 'append',
      persistSession: false, sessionDir: '.state', inheritContext: true, runInBackground: false, isolated: false,
      isolation: 'off', cacheRetention: 'long' });
    agent('tools: ext:git\nallowed_subagents: true');
    expect(load().get('review')).toMatchObject({ tools: ['ext:git'], allowedSubagents: 'all' });
    write('.pi/agents/review.md', '\uFEFF---\r\ntools: none\r\nextensions: none\r\n---\r\n Text ');
    expect(load().get('review')).toMatchObject({ tools: [], extensions: false, prompt: 'Text' });
    write('.pi/agents/review.md', 'No YAML');
    expect(load().get('review')?.tools).toBeUndefined();
    expect(load().get('review')).toMatchObject({ prompt: 'No YAML', promptMode: 'replace', skills: true, extensions: true });
  });

  it('reports a skipped override once per breakage; strict loading names the offending local file', () => {
    const warn = silent();
    const old = agent('description: user', 'review', 'home');
    const broken = agent('description: [');
    expect(load().get('review')?.path).toBe(old);
    load();
    expect(warn).toHaveBeenCalledTimes(2);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining(broken));
    expect(warn).toHaveBeenCalledWith(expect.stringContaining(`now loads from ${old}`));
    expect(() => load(true, true)).toThrow(broken);
    agent('name: bad:name');
    expect(load().has('bad:name')).toBe(false);
    agent('description: [');
    load();
    expect(warn).toHaveBeenCalledTimes(5);
  });
});

describe('installed package resources', () => {
  it('respects project trust, case-insensitive gates, deduplication and user overrides', () => {
    write('home/settings.json', { packages: ['./pkg', { source: './link' }] });
    write('home/pkg/package.json', { name: '@team/Helpers', pi: { subagents: { agents: ['agents', 'agents', '!agents/no.md'] } } });
    const path = agent('name: service', 'user', 'home/pkg');
    agent('description: excluded', 'no', 'home/pkg');
    symlinkSync(join(agentDir, 'pkg'), join(agentDir, 'link'));
    write('.pi/settings.json', { packages: ['./other'] });
    write('.pi/other/package.json', { 'pi-subagents': ['one.md'] });
    write('.pi/other/one.md', 'Project package');
    opts.disableDefaultAgents = true;
    expect([...load(false).keys()]).toEqual(['service']);
    expect([...load().keys()]).toEqual(['service', 'one']);
    for (const gate of ['HELPERS', '@Team/helpers', './pkg']) {
      opts.packageAgents = [gate];
      expect([...load().values()].map(p => p.path)).toEqual([path]);
    }
    opts.packageAgents = [];
    expect(load().size).toBe(0);
    opts.packageAgents = false;
    expect(load().size).toBe(0);
    opts.packageAgents = true;
    agent('enabled: false', 'service', 'home');
    expect(load().get('service')?.enabled).toBe(false);
  });

  it('contains symlinks, rejects oversized and broken entries, and rereads declarations under strict mode', () => {
    const warn = silent();
    opts.disableDefaultAgents = true;
    write('home/settings.json', { packages: ['./pkg'] });
    write('home/pkg/package.json', { pi: { subagents: ['agents', '../other.md', 'agents', './one.md'] } });
    const outside = write('home/other.md', 'Outside');
    agent('name: good', 'ok', 'home/pkg');
    agent('description: [', 'broken', 'home/pkg');
    write('home/pkg/agents/big.md', 'x'.repeat(1_048_577));
    write('home/pkg/one.md', 'One');
    symlinkSync(outside, join(agentDir, 'pkg/agents/escape.md'));
    expect([...load(true, true).keys()]).toEqual(['good', 'one']);
    expect(warn).toHaveBeenCalledTimes(2);
    write('home/pkg/package.json', { pi: { subagents: ['one.md'] } });
    expect([...load().keys()]).toEqual(['one']);
  });
});

describe('model policy', () => {
  it('shows the authored description, every model choice and explicit false pins', () => {
    agent(`name: audit
description: Check. Report.
model: ${JSON.stringify([...ids, ids[0]])}
tools: Read, Write, ext:x, mcp__db
disallowed_tools: Write
run_in_background: false`);
    const profile = load().get('audit')!;
    expect(profile.model).toEqual(ids);
    const suffix = '(built-ins: read; exact models (default first): local/org/fast | local/other:free; pinned: run_in_background=false)';
    expect(roster([profile])).toBe(`- audit: Check. Report. ${suffix}`);
    expect(roster([{ ...audit, model: 'other:free', thinking: 'max', inheritContext: false, isolated: true, isolation: 'off' }]))
      .toBe('- audit: Check. Report. (built-ins: *; extensions: off; pinned: model=other:free, thinking=max, inherit_context=false, isolated=true, isolation=off)');
  });

  it.each(['[]', 'null', 'false', '42', '{}', "''", "'*'", '[local/org/fast, bad]', '[local/org/fast, null]',
    '[local/org/fast, local/]', '[local/org/fast, /id]', '[local/org/fast, *]', '[local/org/fast',
    '[local/org/fast]\nmodel: local/other:free'])('denies the entire invalid policy %s, including explicit requests', raw => {
    silent();
    agent(`name: 'general-purpose' # override\nmodel: ${raw}`);
    const p = select(load(), 'general-purpose');
    expect(roster([p])).toContain('invalid model list — cannot run');
    for (const input of [undefined, ids[0]]) expect(() => choose(context(), p, input, opts)).toThrow('Invalid model');
  });

  it('keeps wildcard tools and aliases raw while describing their effective built-ins', () => {
    agent('tools: ALL, ext:git, mcp__db\ndisallowedTools: Glob, MultiEdit');
    const p = load().get('review')!;
    expect(p.tools).toEqual(['ALL', 'ext:git', 'mcp__db']);
    expect(roster([p])).toBe('- review: review (built-ins: read,bash,write,grep,ls)');
    expect(roster([{ ...audit, tools: ['Glob', 'ext:x', 'mcp__db'] }])).toContain('built-ins: find)');
    expect(roster([{ ...p, extensions: false }])).toContain('extensions: off');
  });

  it('holds a malformed override in place and recovers on edit; resumes must match the new policy', () => {
    const warn = silent();
    const ctx = context();
    const path = write('.pi/agents/review.md', '---\nname: Explore\nmodel: [local/org/fast]\n');
    expect(() => load(true, true)).toThrow(path);
    expect(select(load(), 'Explore').model).toEqual([]);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining(path));
    agent('name: Explore\nmodel: other:free');
    const pinned = select(load(), 'Explore');
    expect(choose(ctx, pinned, ids[0], opts)).toBe(other);
    expect(() => choose(ctx, pinned, undefined, opts, fast)).toThrow('not allowed');
    agent('name: Explore\nmodel:\n  - local/org/fast\n  - local/other:free');
    const list = select(load(), 'Explore');
    expect(choose(ctx, list, undefined, opts, other)).toBe(other);
    expect(() => choose(ctx, list, undefined, opts, mirror)).toThrow('not allowed');
  });

  it('uses the first exact ID, never substitutes providers, virtual routes or another choice', () => {
    const p = { ...audit, model: ids };
    expect(choose(context(), p, undefined, opts)).toBe(fast);
    for (const request of ['', 'other:free', ' local/other:free', 'local/OTHER:free', 'local/*', 'gateway/org/fast']) {
      expect(() => choose(context(), p, request, opts)).toThrow('not allowed');
    }
    const ctx = context([mirror, other]);
    expect(() => choose(ctx, p, undefined, opts)).toThrow('not found');
    expect(() => choose(ctx, audit, ids[0], opts)).toThrow('not found');
    expect(choose(ctx, p, ids[1], opts)).toBe(other);
    const noAvailability = context();
    Object.assign(noAvailability.modelRegistry, { getAvailable: undefined });
    expect(() => choose(noAvailability, p, ids[0], opts)).toThrow('not found');
    for (const replacement of [mirror, { ...fast, api: 'pi-virtual' }]) {
      const swapped = context();
      Object.assign(swapped.modelRegistry, { find: () => replacement });
      expect(() => choose(swapped, p, ids[0], opts)).toThrow('not found');
    }
  });

  it('inherits or resolves exact provider/model and unique exact IDs, never names or fragments', () => {
    const ctx = context([...models, { ...other, id: 'other:free-latest', name: 'New Other' }]);
    expect(choose(ctx, audit, undefined, opts)).toBe(mirror);
    expect(choose(ctx, audit, 'local/org/fast', opts)).toBe(fast);
    expect(choose(ctx, audit, 'other:free', opts)).toBe(other);
    for (const input of ['OTHER:FREE', ' other:free ', 'Other', 'Fast 2', 'free', 'fast', 'local/fast', 'local/OTHER:free']) {
      expect(() => choose(ctx, audit, input, opts)).toThrow('not found');
      expect(() => choose(ctx, { ...audit, model: input }, ids[0], opts)).toThrow(/not found|Invalid model/);
    }
    const ambiguous = context([...models, { ...other, provider: 'gateway' }]);
    expect(() => choose(ambiguous, audit, 'other:free', opts)).toThrow(/Ambiguous.*gateway\/other:free, local\/other:free/);
    expect(choose(ambiguous, audit, ids[1], opts)).toBe(other);
  });

  it('uses only global enabledModels for untrusted launches and resumes', () => {
    write('home/settings.json', { enabledModels: [ids[0]] });
    write('.pi/settings.json', { enabledModels: [ids[1]] });
    opts.scopeModels = true;
    const ctx = context(models, false);
    expect(choose(ctx, audit, ids[0], opts)).toBe(fast);
    expect(() => choose(ctx, audit, ids[1], opts)).toThrow('not in scope');
    expect(() => choose(ctx, audit, undefined, opts, other)).toThrow('not in scope');
  });

  it('keeps differently cased model IDs distinct even if a configured ID is unavailable', () => {
    opts.scopeModels = true;
    const upper = { ...other, id: other.id.toUpperCase() };
    write('.pi/settings.json', { enabledModels: ['local/' + upper.id] });
    for (const ctx of [context([...models, upper]), context()]) {
      expect(() => choose(ctx, audit, ids[1], opts)).toThrow('not in scope');
      expect(() => choose(ctx, audit, undefined, opts, other)).toThrow('not in scope');
    }
  });

  it('errors on explicit out-of-scope choices, warns for authored defaults and inheritance, and reloads scope', () => {
    const ctx = context();
    const p = { ...audit, model: ids };
    write('home/settings.json', { enabledModels: [ids[0]] });
    write('.pi/settings.json', { enabledModels: [ids[1]] });
    expect(choose(ctx, p, ids[0], opts)).toBe(fast);
    opts.scopeModels = true;
    expect(() => choose(ctx, p, ids[0], opts)).toThrow(/not in scope[\s\S]*local\/other:free/);
    expect(choose(ctx, p, ids[1], opts)).toBe(other);
    expect(choose(ctx, p, undefined, opts)).toBe(fast);
    expect(choose(ctx, audit, undefined, opts)).toBe(mirror);
    expect(choose(ctx, { ...audit, model: ids[0] }, ids[1], opts)).toBe(fast);
    expect(ctx.ui.notify).toHaveBeenCalledTimes(3);
    expect(ctx.ui.notify).toHaveBeenCalledWith(expect.stringContaining('out-of-scope'), 'warning');
    write('.pi/settings.json', {});
    expect(choose(ctx, p, ids[0], opts)).toBe(fast);
    expect(() => choose(ctx, p, undefined, opts, other)).toThrow('not in scope');
    write('.pi/settings.json', { enabledModels: ['local/*', 'other:free'] });
    expect(choose(ctx, p, ids[1], opts)).toBe(other);
  });
});
