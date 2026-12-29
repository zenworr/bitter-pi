import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { SessionManager } from '@earendil-works/pi-coding-agent';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { captureHistory } from '../../src/agents/history.ts';
import { identity, inherited, prompt } from '../../src/agents/prompt.ts';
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
  return { ctx, job, cwd: project } as ChildOptions;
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
  expect(text.split('\n\n<agent_instructions>')[0]).toBe([intro, policy, custom].join('\n\n'));
  expect(text).toContain('<agent_instructions>\nRole text.\n</agent_instructions>');
  for (const forced of [[intro, inventory].join('\n\n'), 'Custom\n\n' + inventory, '<skills>\nPolicy\n</skills>']) {
    const child = options({ promptMode: 'append', prompt: '' }, forced + (forced.startsWith('Custom') ? `\n\n${cwd}` : ''));
    expect(prompt(child)).toBe(forced);
    expect(prompt(child)).not.toContain('agent_instructions');
  }
});

it('preserves a literal invocation example and keeps an empty replacement independent of Pi defaults', () => {
  const example = `Example:\n\n${identity(options())}`;
  expect(prompt(options({ promptMode: 'append', prompt: '' }, example))).toBe(example);
  const fresh = prompt(options({ promptMode: 'replace', prompt: '' }, example));
  expect(fresh.trim()).not.toBe('');
  expect(fresh).not.toContain('Example:');
});

it.each(['append', 'replace'] as const)('uses the child cwd and role in %s mode', promptMode => {
  const o = options({ promptMode });
  const text = prompt(o);
  expect(text.startsWith('Parent policy.')).toBe(promptMode === 'append');
  expect(text).not.toContain('<active_agent');
  expect(identity(o)).toContain('Your final answer is returned to the agent or program that started you.');
  expect(identity(o)).toContain(`<active_agent name="review"/>`);
  expect(identity(o)).toContain(`Working directory: ${o.cwd}\nPlatform: ${process.platform}`);
  expect(text.endsWith(promptMode === 'append' ? '<agent_instructions>\nRole text.\n</agent_instructions>' : 'Role text.')).toBe(true);
});

it('leaves discovery to Pi without embedding project or user skill bodies', () => {
  put(join(project, '.pi/skills/topic.md'), 'project skill');
  put(join(agent, 'skills/topic.md'), 'user skill');
  const child = options({ skills: true });
  expect(prompt(child)).not.toContain('skill');
  child.ctx.isProjectTrusted = () => false;
  expect(prompt(child)).not.toContain('skill');
});

it('ignores legacy profile memory even in a trusted project', () => {
  put(join(project, '.pi/agent-memory/review/MEMORY.md'), 'private notes');
  const o = options();
  Object.assign(o.job.profile, { memory: 'project' });
  expect(prompt(o)).toBe(prompt(options()));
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

it('fails closed on absent or stale grants, even if a leaf id is reused', () => {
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
  expect(inherited({ ...job, parentHistory: undefined })).toBe('');
});

it('bounds inherited projection by the newest retained range across older compactions and acceptance bursts', () => {
  const sm = SessionManager.inMemory(project);
  const user = (content: string) => sm.appendMessage({ role: 'user', content, timestamp: 0 });
  for (let i = 0; i < 200; i++) user('summarized');
  const kept = user('original');
  sm.appendCompaction('old summary', kept, 10);
  sm.appendContextEdit(kept, { content: 'old edit' });
  sm.appendCompaction('latest', kept, 20);
  sm.appendContextEdit(kept, { content: 'visible' });
  sm.appendContextEdit(user('removed'), null);
  const reads = vi.spyOn(sm, 'getEntry'), branches = vi.spyOn(sm, 'getBranch');
  for (let i = 0; i < 40; i++) {
    sm.appendCustomEntry('subagents:record', { id: i });
    expect(inherited(grant(sm))).toBe('# Parent Conversation Context\n[Summary]: latest\n\n[User]: visible\n\n---\n# Your Task (below)\n');
  }
  expect(branches).not.toHaveBeenCalled();
  expect(reads.mock.calls.length).toBeLessThan(400);
});

it('never inherits another manager’s text via a shared trailing custom entry', () => {
  const a = SessionManager.inMemory(project);
  a.appendMessage({ role: 'user', content: 'private', timestamp: 0 });
  a.appendCustomEntry('subagents:record', {});
  const [message, tail] = a.getEntries();
  const b = SessionManager.inMemory(project, undefined, [
    { ...message, type: 'message', message: { role: 'user', content: 'own', timestamp: 0 } }, tail,
  ]);
  expect(inherited(grant(a))).toContain('private');
  expect(inherited(grant(b))).toBe('# Parent Conversation Context\n[User]: own\n\n---\n# Your Task (below)\n');
});

it('stops at a full cut without scanning any discarded turns', () => {
  const sm = SessionManager.inMemory(project);
  const user = (content: string) => sm.appendMessage({ role: 'user', content, timestamp: 0 });
  user('discarded');
  const cut = sm.appendCompaction('summary', null, 10);
  user('new');
  const reads = vi.spyOn(sm, 'getEntry');
  expect(inherited(grant(sm))).toBe('# Parent Conversation Context\n[Summary]: summary\n\n[User]: new\n\n---\n# Your Task (below)\n');
  expect(reads.mock.calls.at(-1)).toEqual([cut]);
});
