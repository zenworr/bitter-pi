import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { SessionManager } from '@earendil-works/pi-coding-agent';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { captureHistory } from '../../src/agents/history.ts';
import { inherited, prompt } from '../../src/agents/prompt.ts';
import type { ChildOptions, Job, Profile } from '../../src/agents/types.ts';

let home: string, project: string, agent: string;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'child-prompt-'));
  project = join(home, 'project');
  agent = join(home, 'agent');
  vi.stubEnv('HOME', home);
  vi.stubEnv('USERPROFILE', home);
  vi.stubEnv('PI_CODING_AGENT_DIR', agent);
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});
function put(file: string, body: string) {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, body);
}
function options(profile: Partial<Profile> = {}, parent = 'Parent policy.') {
  const ctx = { cwd: project, getSystemPrompt: () => parent, isProjectTrusted: () => true };
  const job = { profile: { name: 'review', prompt: 'Role text.', ...profile }, isolated: false };
  return { ctx, job, cwd: project, configCwd: project } as ChildOptions;
}

it('retains the parent policy prefix and examples, dropping only Pi inventory and generated suffix', () => {
  const cwd = `<cwd>\n${project.replaceAll('\\', '/')}\n</cwd>`;
  const intro = 'You are a coding assistant running inside pi, a coding agent harness.';
  const inventory = '<tools>\n- write: Files\n\nAdditional tools may be available.\n</tools>';
  const policy = '<rules>\nSafeguards.\n</rules>\n\n<project_context>\n<tools>\nExamples\n</tools>\n</project_context>';
  const custom = '<model>\nProject model rules.\n</model>';
  const suffix = ['<skills>\n<available_skills>\nprivate list\n</available_skills>\n</skills>',
    '<model>\nYou are powered by the model M (provider: p).\n</model>', cwd, '<ext>\nParent only\n</ext>'];
  const o = options({ promptMode: 'append', skills: false }, [intro, inventory, policy, custom, ...suffix].join('\n\n'));
  const text = prompt(o);
  expect(text.split('\n\n<active_agent name="review"/>')[0]).toBe([intro, policy, custom].join('\n\n'));
  expect(text).toContain('<agent_instructions>\nRole text.\n</agent_instructions>');
  for (const forced of [[intro, inventory].join('\n\n'), 'Custom\n\n' + inventory, '<skills>\nPolicy\n</skills>']) {
    const child = options({ promptMode: 'append', prompt: '' }, forced + (forced.startsWith('Custom') ? `\n\n${cwd}` : ''));
    expect(prompt(child).startsWith(forced + '\n\n<active_agent')).toBe(true);
    expect(prompt(child)).not.toContain('agent_instructions');
  }
});

it.each(['append', 'replace'] as const)('uses the child worktree and role in %s mode', promptMode => {
  const o = options({ promptMode });
  o.cwd = join(home, 'copy');
  o.worktreeBase = project;
  const text = prompt(o);
  expect(text.startsWith('Parent policy.')).toBe(promptMode === 'append');
  expect(text).toContain(`<active_agent name="review"/>`);
  expect(text).toContain(`Working directory: ${o.cwd}\nPlatform: ${process.platform}`);
  expect(text).toContain(`never in ${project}`);
  expect(text).toContain('Role text.');
});

it('preloads only named skills in order from config roots, respecting precedence, depth and isolation', () => {
  put(join(project, '.pi/skills/topic.md'), 'project flat');
  put(join(project, '.agents/skills/topic/SKILL.md'), 'ignored');
  put(join(project, '.agents/skills/group/beta/SKILL.md'), 'project nested');
  put(join(project, '.agents/skills/group/deep/beta/SKILL.md'), 'ignored');
  put(join(agent, 'skills/beta.md'), 'ignored');
  put(join(agent, 'skills/global/SKILL.md'), 'user skill');
  const o = options({ skills: ['beta', 'topic', 'global'] });
  o.cwd = join(home, 'different');
  expect(prompt(o)).toMatch(/beta\nproject nested.*topic\nproject flat.*global\nuser skill/s);
  o.job.isolated = true;
  expect(prompt(o)).not.toContain('Preloaded Skill');
});

it('does not inject untrusted project data in place of a user skill or scoped notes', () => {
  put(join(project, '.pi/skills/topic.md'), 'untrusted skill');
  put(join(project, '.pi/agent-memory/review/MEMORY.md'), 'untrusted notes');
  put(join(agent, 'skills/topic.md'), 'user skill');
  const o = options({ skills: ['topic'], memory: 'project' });
  o.ctx.isProjectTrusted = () => false;
  const text = prompt(o);
  expect(text).toContain('user skill');
  expect(text).not.toContain('untrusted');
  expect(text).not.toContain('MEMORY.md');
});

it('rejects escapes, symlinked roots, files and directories, hidden and nested skills', () => {
  const root = join(project, '.pi/skills');
  put(join(project, '.pi/outside.md'), 'private');
  for (const dir of ['node_modules', '.hidden', 'outer']) put(join(root, dir, 'inner/SKILL.md'), 'private');
  put(join(root, 'outer/SKILL.md'), 'private');
  symlinkSync(join(root, 'outer'), join(root, 'linked'));
  symlinkSync(join(project, '.pi/outside.md'), join(root, 'alias.md'));
  put(join(home, 'elsewhere/skills/leak.md'), 'private');
  symlinkSync(join(home, 'elsewhere'), join(project, '.agents'));
  const text = prompt(options({ skills: ['../outside', 'linked', 'alias', 'inner', 'leak'] }));
  expect(text).not.toContain('private');
  expect(text).toContain('not found');
});

it('offers scoped memory only through existing permissions and never writes notes automatically', () => {
  const file = join(project, '.pi/agent-memory/review/MEMORY.md');
  const o = options({ memory: 'project', tools: ['read', 'edit'], disallowedTools: ['write'] });
  expect(prompt(o)).toContain(file);
  expect(existsSync(file)).toBe(false);
  put(file, Array.from({ length: 201 }, (_, n) => `note ${n + 1}`).join('\n'));
  o.job.profile.disallowedTools!.push('edit');
  const text = prompt(o);
  expect(text).toMatch(/read-only/i);
  expect(text).toContain('note 200');
  expect(text).not.toContain('note 201');
  expect(text).not.toContain(file);
  expect(o.job.profile.tools).toEqual(['read', 'edit']);
  o.job.profile.disallowedTools!.push('read');
  expect(prompt(o)).not.toContain('note 1');
  expect(prompt(options({ memory: 'local', tools: [] }))).toMatch(/read-only/i);
  expect(existsSync(join(project, '.pi/agent-memory-local'))).toBe(false);
});

it('does not inject memory or claim writable access for case-insensitively denied built-ins', () => {
  put(join(project, '.pi/agent-memory/review/MEMORY.md'), 'denied notes');
  const text = prompt(options({ memory: 'project', disallowedTools: ['Read', 'EDIT', 'Write'] }));
  expect(text).not.toContain('denied notes');
  expect(text).toContain('(read-only)');
});

it('uses legacy user memory only until current memory exists, never following links', () => {
  const o = options({ memory: 'user' });
  const legacy = join(home, '.pi/agent-memory/review/MEMORY.md');
  const current = join(agent, 'agent-memory/review/MEMORY.md');
  put(legacy, 'legacy notes');
  expect(prompt(o)).toContain('legacy notes');
  put(current, 'current notes');
  expect(prompt(o)).toContain('current notes');
  rmSync(current);
  symlinkSync(legacy, current);
  expect(prompt(o)).not.toContain('legacy notes');
  mkdirSync(join(project, '.pi'), { recursive: true });
  symlinkSync(join(home, '.pi/agent-memory'), join(project, '.pi/agent-memory-local'));
  expect(prompt(options({ memory: 'local' }))).not.toContain('legacy notes');
  expect(() => prompt(options({ name: '../other', memory: 'user' }))).toThrow(/unsafe/i);
});

function grant(manager: SessionManager) {
  return { ...options().job, isolated: true, inheritContext: true, parentHistory: captureHistory(manager) } as Job;
}

it('hands off the captured active text, including summaries and edits but not other branches or tool data', () => {
  const manager = SessionManager.inMemory(project);
  const user = (content: string) => manager.appendMessage({ role: 'user', content, timestamp: 0 });
  user('obsolete');
  const kept = user('original');
  manager.appendCompaction('before', kept, 100);
  manager.appendContextEdit(kept, { content: 'edited' });
  const branch = manager.getLeafId();
  user('abandoned');
  manager.branchWithSummary(branch, 'decision');
  manager.appendMessage({ role: 'assistant', api: 'openai-responses', provider: 'openai', model: 'synthetic',
    stopReason: 'toolUse', timestamp: 1,
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    content: [{ type: 'thinking', thinking: 'hidden' }, { type: 'text', text: 'one' },
      { type: 'toolCall', id: 'id', name: 'read', arguments: { path: 'hidden' } }, { type: 'text', text: 'two' }] });
  manager.appendMessage({ role: 'toolResult', toolCallId: 'id', toolName: 'read', isError: false,
    content: [{ type: 'text', text: 'irrelevant' }], timestamp: 2 });
  const job = grant(manager);
  user('later');
  manager.branch(kept);
  user('unrelated');
  expect(inherited(job)).toBe('# Parent Conversation Context\n[Summary]: before\n\n[User]: edited\n\n' +
    '[Summary]: decision\n\n[Assistant]: one\ntwo\n\n---\n# Your Task (below)\n');
});

it('fails closed on absent, denied or stale grants, even if a leaf id is reused', () => {
  const manager = SessionManager.inMemory(project);
  const empty = grant(manager);
  manager.appendMessage({ role: 'user', content: 'request', timestamp: 0 });
  const job = grant(manager);
  const anchor = job.parentHistory!;
  expect(inherited(job)).toContain('request');
  expect(inherited(empty)).toBe('');
  expect(inherited({ ...job, isolated: false })).toBe('');
  expect(inherited({ ...job, inheritContext: false })).toBe('');
  expect(inherited({ ...job, parentHistory: { ...anchor, session: 'different' } })).toBe('');
  expect(inherited({ ...job, parentHistory: { ...anchor, leaf: { ...anchor.leaf! } } })).toBe('');
  job.profile.disallowedTools = ['parent_history_file'];
  expect(inherited(job)).toBe('');
});
