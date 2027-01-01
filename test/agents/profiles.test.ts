import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { choose, permitted, profiles, roster, select, settings } from '../../src/agents/profiles.ts';
import type { Context, Profile } from '../../src/agents/types.ts';

let cwd: string;
const fast = { provider: 'local', id: 'org/fast', name: 'Fast 2' };
const other = { provider: 'local', id: 'other:free', name: 'Other' };
const mirror = { ...fast, provider: 'gateway' };
const models = [fast, other, mirror];
const ids = ['local/org/fast', 'local/other:free'];
const audit: Profile = { name: 'audit', description: 'Check. Report.', prompt: '' };

function context(available = models) {
  const modelRegistry = {
    getAvailable: () => available, getAll: () => models,
    find: (provider: string, id: string) => models.find(m => m.provider === provider && m.id === id),
  };
  return { model: mirror, modelRegistry } as unknown as Context;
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
const load = (trusted = true) => profiles(cwd, trusted);
const silent = () => vi.spyOn(console, 'warn').mockImplementation(() => {});

beforeEach(() => {
  cwd = mkdtempSync(join(import.meta.dirname, '.profiles-'));
  const agentDir = join(cwd, 'home');
  vi.stubEnv('HOME', agentDir);
  vi.stubEnv('PI_CODING_AGENT_DIR', agentDir);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(cwd, { force: true, recursive: true });
});

describe('effective settings', () => {
  it('returns a fresh serializable view, validating project values before overriding user settings', () => {
    const defaults = trustedSettings();
    expect(defaults).toStrictEqual({ maxConcurrent: 10, maxSubagentDepth: null,
      rememberAgents: true, reportUsage: true, widgetMode: 'all',
      showModel: false, showCost: false });
    write('home/subagents.json', { maxConcurrent: 1, widgetMode: 'off', showModel: true });
    write('.pi/subagents.json', { maxConcurrent: 0, maxSubagentDepth: -1,
      widgetMode: 'background', rememberAgents: false, showCost: true, extra: true });
    const view = trustedSettings();
    expect(view).toStrictEqual({ ...defaults, maxConcurrent: 1, widgetMode: 'off',
      rememberAgents: false, showModel: true, showCost: true });
    expect(JSON.parse(JSON.stringify(view))).toEqual(view);
    write('.pi/subagents.json', { maxConcurrent: 3, maxSubagentDepth: 0, widgetMode: 'off' });
    expect(trustedSettings()).toStrictEqual({ ...defaults, maxConcurrent: 3, maxSubagentDepth: 0,
      showModel: true, widgetMode: 'off' });
  });

  it('does not let invalid overrides remove a configured depth limit', () => {
    write('home/subagents.json', { maxSubagentDepth: 2 });
    for (const maxSubagentDepth of [null, -1, 1.5, 'all']) {
      write('.pi/subagents.json', { maxSubagentDepth });
      expect(trustedSettings().maxSubagentDepth).toBe(2);
    }
  });

  it('accepts large limits but ignores project integers outside the safe range', () => {
    const large = { maxConcurrent: 1025, maxSubagentDepth: 17 };
    write('home/subagents.json', large);
    write('.pi/subagents.json', { maxConcurrent: 2 ** 53, maxSubagentDepth: 2 ** 53 });
    expect(trustedSettings()).toMatchObject(large);
  });

  it('keeps global settings and profiles until Pi trusts the project', () => {
    write('home/subagents.json', { rememberAgents: false });
    write('.pi/subagents.json', { rememberAgents: true });
    agent('description: user', 'review', 'home');
    agent('description: workspace', 'review', '.agents');
    agent('description: local', 'plan');
    expect(settings(cwd, false).rememberAgents).toBe(false);
    const registry = load(false);
    expect([...registry.keys()]).toEqual(['review']);
    expect(registry.get('review')?.description).toBe('user');
    expect(trustedSettings().rememberAgents).toBe(true);
    expect([...load().keys()]).toEqual(['review', 'plan']);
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

  it('isolates malformed settings and reports the path', () => {
    const warn = silent();
    write('home/subagents.json', { showCost: true });
    const broken = write('.pi/subagents.json', '{');
    expect(trustedSettings().showCost).toBe(true);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining(broken));
  });
});

describe('profile discovery and dispatch', () => {
  it('ships only general-purpose, with nesting and no implicit model or delivery pins', () => {
    const registry = load();
    expect([...registry.keys()]).toEqual(['general-purpose']);
    const general = select(registry, ' GENERAL-PURPOSE ');
    expect(roster([general])[0]).toContain('inherits project instructions');
    expect(general).toMatchObject({ name: 'general-purpose', allowedSubagents: 'all', promptMode: 'append' });
    expect(general.tools).toBeUndefined();
    expect(roster([general])[0]).toContain('built-ins: inherited');
    expect(general.model).toBeUndefined();
    expect(load().get('general-purpose')).not.toBe(general);
    agent('description: local');
    expect([...load(false).keys()]).toEqual(['general-purpose']);
    expect([...load().keys()]).toEqual(['review']);
    expect(() => select(load(), 'general-purpose')).toThrow('Unknown or disabled');
  });

  it('does not install general-purpose even when the only custom profile is disabled', () => {
    agent('enabled: false', 'retired');
    const registry = load();
    for (const name of ['missing', 'retired', 'general-purpose']) {
      expect(() => select(registry, name)).toThrow('Enabled profiles: (none)');
    }
  });

  it('applies file precedence and requires exact case when names are ambiguous', () => {
    agent('name: Audit\ndescription: user', 'global', 'home');
    agent('name: Audit\ndescription: workspace', 'shared', '.agents');
    expect(load().get('Audit')?.description).toBe('workspace');
    const path = agent('name: Audit\ndescription: local');
    agent('name: audit', 'duplicate');
    agent('enabled: false', 'general-purpose');
    const registry = load();
    expect(select(registry, 'Audit')).toMatchObject({ path, description: 'local' });
    expect(select(registry, 'audit').name).toBe('audit');
    expect(() => select(registry, 'AUDIT')).toThrow('Unknown or disabled');
    expect(() => select(registry, 'missing')).toThrow('Enabled profiles: Audit, audit');
    expect(() => select(registry, 'general-purpose')).toThrow('disabled');
    expect(roster([...registry.values()]).join('\n')).not.toContain('general-purpose');
    agent('enabled: true', 'general-purpose');
    expect(select(load(), 'general-purpose').allowedSubagents).toBeUndefined();
  });

  it('matches delegation aliases only when unique and never skips an exact disabled name', () => {
    agent('name: Audit', 'one');
    const unique = load();
    const profile = select(unique, 'AUDIT');
    expect(permitted(unique, ['audit'])(profile)).toBe(true);
    agent('name: audit\nenabled: false', 'two');
    const both = load();
    const enabled = select(both, 'Audit');
    for (const name of ['audit', 'AUDIT']) {
      expect(() => select(both, name)).toThrow('Unknown or disabled');
      expect(permitted(both, [name])(enabled)).toBe(false);
    }
    expect(permitted(both, ['Audit'])(enabled)).toBe(true);
  });

  it('reads built-ins, exact denials, delegation lists and explicit boolean pins', () => {
    const path = agent(`name: ' Code Reviewer '
tools: [read, find, edit, ls]
disallowed_tools: [find, git_status]
extensions: false
skills: false
allowed_subagents: [Plan, Explore]
thinking: max
prompt_mode: append
persist_session: false
inherit_context: true
isolated: false`);
    expect(select(load(), 'Code Reviewer')).toMatchObject({ path, description: 'Code Reviewer',
      prompt: 'Do the work.', tools: ['read', 'find', 'edit', 'ls'], disallowedTools: ['find', 'git_status'],
      extensions: false, skills: false, allowedSubagents: ['Plan', 'Explore'], thinking: 'max', promptMode: 'append',
      persistSession: false, inheritContext: true, isolated: false });
    agent('allowed_subagents: all\nisolated: true');
    expect(load().get('review')).toMatchObject({ allowedSubagents: 'all', isolated: true });
    agent('allowed_subagents: Plan');
    expect(load().get('review')?.allowedSubagents).toEqual(['Plan']);
    write('.pi/agents/review.md', '\uFEFF---\r\ntools: []\r\nextensions: false\r\n---\r\n Text ');
    expect(load().get('review')).toMatchObject({ tools: [], extensions: false, prompt: 'Text' });
    write('.pi/agents/review.md', 'No YAML');
    expect(load().get('review')?.tools).toBeUndefined();
    expect(load().get('review')).toMatchObject({ prompt: 'No YAML', promptMode: 'replace', skills: true, extensions: true });
  });

  it('distinguishes inherited built-ins from an empty pin and applies exact profile vetoes', () => {
    const disallowedTools = ['bash', 'powershell', 'history'];
    expect(roster([
      { ...audit, disallowedTools },
      { ...audit, tools: [], extensions: false },
      { ...audit, tools: ['read', 'bash'], disallowedTools },
    ])).toEqual([
      '- audit: Check. Report. (built-ins: inherited except bash,powershell)',
      '- audit: Check. Report. (pinned built-ins: none; extensions: off)',
      '- audit: Check. Report. (pinned built-ins: read)',
    ]);
  });

  it('keeps current and similarly named extension denials exact', () => {
    const names = ['history', 'store_keys', 'background_export', 'parent_history_file_v2', 'Agent_history'];
    agent('disallowed_tools: ' + names.join(', '));
    expect(select(load(), 'review').disallowedTools).toEqual(names);
  });

  it.each([
    'run_in_background: false', 'disallowed_tools: [read, "job_*"]',
    ...['Agent', 'get_subagent_result', 'stop_subagent', 'steer_subagent', 'subagent_history_file', 'parent_history_file',
      'background_run', 'background_watch', 'background_list', 'background_read', 'background_cancel', 'history_file',
      'global_history_file', 'agent', 'agent_steer', 'agent_stop', 'agent_result', 'agent_history', 'parent_history',
      'job_cancel', 'job_read', 'job_list', 'job_watch'].map(name => 'disallowed_tools: [read, ' + name + ']'),
    'description: [', 'name: bad:name', 'tools: [read, null]', 'tools: [read, unknown]', 'tools: [Glob]',
    'tools: [ext:git]', 'tools: ["*"]', 'disallowed_tools: [read, "git_*"]', 'disallowed_tools: [null]',
    'allowed_subagents: true', 'allowed_subagents: ["*"]', 'allowed_subagents: [Plan, null]',
    'extensions: [git]', 'skills: [review]', 'extensions: "false"', 'skills: "false"',
    'exclude_extensions: [git]', 'isolation: worktree', 'disallowed_tools: Bash', 'disallowed_tools: MultiEdit',
    'disallowed_tools: glob', 'disallowed_tools: mcp__server', 'disallowed_tools: recall', 'disallowed_tools: memory_search',
  ])('warns and never elevates an invalid sole profile to general-purpose: %s', fields => {
    const warn = silent();
    const path = agent(fields);
    const registry = load();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining(path));
    expect(() => select(registry, 'review')).toThrow('Enabled profiles: (none)');
    expect(() => select(registry, 'general-purpose')).toThrow('Enabled profiles: (none)');
  });

  it.each([['review', 'description: ['], ['override', 'name: review\ntools: [read, ext:git]']])(
    'blocks a broken %s.md without exposing the user profile', (file, fields) => {
      const warn = silent();
      agent('description: user', 'review', 'home');
      agent('description: local', 'plan');
      const broken = agent(fields, file);
      expect(select(load(false), 'review').description).toBe('user');
      expect(warn).not.toHaveBeenCalled();
      const registry = load();
      expect(warn).toHaveBeenCalledWith(expect.stringContaining(broken));
      expect(() => select(registry, 'review')).toThrow('Enabled profiles: plan');
      expect(select(registry, 'plan').description).toBe('local');
      expect(roster([...registry.values()]).join('\n')).not.toContain('review');
    });
});

describe('model policy', () => {
  it('shows the authored description and every model choice', () => {
    agent(`name: audit
description: Check. Report.
model: ${JSON.stringify([...ids, ids[0]])}
tools: [read, write]
disallowed_tools: [write]`);
    const profile = load().get('audit')!;
    expect(profile.model).toEqual(ids);
    const suffix = '(pinned built-ins: read; exact models (default first): local/org/fast | local/other:free)';
    expect(roster([profile])[0]).toBe(`- audit: Check. Report. ${suffix}`);
    expect(roster([{ ...audit, model: ids[1], thinking: 'max', inheritContext: false, isolated: true }])[0])
      .toBe('- audit: Check. Report. (built-ins: inherited; extensions: off; pinned: model=local/other:free, thinking=max, inherit_context=false, isolated=true)');
  });

  it.each([
    '[]', 'null', 'false', '42', '{}', "''", "'*'", 'other:free', 'local/', '/id', 'local/*',
    '[local/org/fast, bad]', '[local/org/fast, null]', '[local/org/fast, local/]', '[local/org/fast, /id]',
    '[local/org/fast, *]', '[local/org/fast', '[local/org/fast]\nmodel: local/other:free',
  ])('disables the whole profile for an invalid model policy: %s', raw => {
    const warn = silent();
    const path = agent(`model: ${raw}`, 'general-purpose');
    const registry = load();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining(path));
    expect(() => select(registry, 'general-purpose')).toThrow('Enabled profiles: (none)');
  });

  it('holds a malformed override in place and recovers on edit; resumes must match the new policy', () => {
    const warn = silent();
    const ctx = context();
    agent('description: user', 'Explore', 'home');
    const path = write('.pi/agents/review.md', '---\nname: Explore\nmodel: [local/org/fast]\n');
    expect(() => select(load(), 'Explore')).toThrow('Unknown or disabled');
    expect(warn).toHaveBeenCalledWith(expect.stringContaining(path));
    agent('name: Explore\nmodel: local/other:free');
    const pinned = select(load(), 'Explore');
    expect(choose(ctx, pinned, ids[0])).toBe(other);
    expect(() => choose(ctx, pinned, undefined, fast)).toThrow('not allowed');
    agent('name: Explore\nmodel:\n  - local/org/fast\n  - local/other:free');
    const list = select(load(), 'Explore');
    expect(choose(ctx, list, undefined, other)).toBe(other);
    expect(() => choose(ctx, list, undefined, mirror)).toThrow('not allowed');
  });

  it('uses the first exact ID, never substitutes providers, virtual routes or another choice', () => {
    const p = { ...audit, model: ids };
    expect(choose(context(), p, undefined)).toBe(fast);
    for (const request of ['', 'other:free', ' local/other:free', 'local/OTHER:free', 'local/*', 'gateway/org/fast']) {
      expect(() => choose(context(), p, request)).toThrow('not allowed');
    }
    const ctx = context([mirror, other]);
    expect(() => choose(ctx, p, undefined)).toThrow('not available');
    expect(() => choose(ctx, audit, ids[0])).toThrow('not available');
    expect(choose(ctx, p, ids[1])).toBe(other);
    for (const replacement of [mirror, { ...fast, api: 'pi-virtual' }]) {
      const swapped = context();
      Object.assign(swapped.modelRegistry, { find: () => replacement });
      const error = replacement === mirror ? 'not found' : 'API mismatch';
      expect(() => choose(swapped, p, ids[0])).toThrow(replacement === mirror ? error : 'not allowed');
      expect(() => choose(swapped, audit, ids[0])).toThrow(error);
      expect(() => choose(swapped, { ...audit, model: ids[0] }, undefined)).toThrow(error);
    }
  });

  it('inherits or resolves only exact provider/model IDs, never bare IDs, names or fragments', () => {
    const ctx = context([...models, { ...other, id: 'other:free-latest', name: 'New Other' }]);
    expect(choose(ctx, audit, undefined)).toBe(mirror);
    expect(choose(ctx, audit, ids[0])).toBe(fast);
    expect(choose(ctx, audit, ids[1])).toBe(other);
    for (const input of ['other:free', 'org/fast', 'OTHER:FREE', ' local/other:free ', 'Other', 'Fast 2',
      'free', 'fast', 'local/fast', 'local/OTHER:free', 'LOCAL/org/fast']) {
      expect(() => choose(ctx, audit, input)).toThrow(/not found|provider\/model|Invalid model/);
      expect(() => choose(ctx, { ...audit, model: input }, ids[0])).toThrow(/not found|provider\/model|Invalid model/);
    }
    const ambiguous = context([...models, { ...other, provider: 'gateway' }]);
    expect(() => choose(ambiguous, audit, 'other:free')).toThrow(/not found|provider\/model|Invalid model/);
    expect(choose(ambiguous, audit, ids[1])).toBe(other);
  });
});
