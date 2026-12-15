import { lstatSync, readFileSync, readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { contentText } from '@earendil-works/pi-ai';
import { buildSessionContext, getAgentDir } from '@earendil-works/pi-coding-agent';
import type { ChildOptions, Context, Job, Profile } from './types.ts';

// A forced prompt without Pi's cwd boundary is opaque. Never strip examples in project policy.
function parent(ctx: Context) {
  const text = ctx.getSystemPrompt();
  const end = text.lastIndexOf(`\n\n<cwd>\n${ctx.cwd.replaceAll('\\', '/')}\n</cwd>`);
  if (end < 0) return text;
  let head = text.slice(0, end).replace(/\n\n<model>\nYou are powered by the model [^\n]+\n<\/model>$/, '');
  const skills = head.lastIndexOf('\n\n<skills>\n');
  if (skills >= 0 && head.endsWith('</available_skills>\n</skills>')) head = head.slice(0, skills);
  if (!/^You are (?:a coding assistant running|an expert coding assistant operating) inside pi,/.test(head)) return head;
  return head.replace(/^([^\n]*)\n\n<tools>\n(?:- |\(none\)).*?\n<\/tools>/s, '$1');
}

// Pi appends tool guidance to its own rules section. Do not copy a parent's unavailable
// tools into that section, and never search or rewrite project files or role instructions.
export function scopedRules(text: string, tools: ChildOptions['parentTools'], active: readonly string[]) {
  if (!tools || !text.startsWith('You are a coding assistant running inside pi,')) return text;
  const rules = /^([^\n]*\n\n<rules>\n)([\s\S]*?)(\n<\/rules>)/;
  return text.replace(rules, (_, prefix, body: string, suffix) => {
    const retained = new Set<string>(), unavailable = new Set<string>();
    for (const t of tools) for (const line of t.promptGuidelines ?? [])
      (active.includes(t.name) ? retained : unavailable).add(line.trim());
    if (!active.includes('bash')) unavailable.add('Use bash for file operations like ls, rg, find');
    const bullets = body.split(/\n(?=- )/).filter(b => !b.startsWith('- ') || retained.has(b.slice(2)) || !unavailable.has(b.slice(2)));
    return prefix + bullets.join('\n') + suffix;
  });
}

const valid = (name: string) => /^[a-z0-9][a-z0-9._-]{0,127}$/i.test(name);
const stat = (path: string) => lstatSync(path, { throwIfNoEntry: false });
function unlinked(path: string): boolean {
  const up = dirname(path);
  return up === path || (unlinked(up) && !stat(path)?.isSymbolicLink());
}

function skill(name: string, cwd?: string) {
  const bases = [getAgentDir(), join(homedir(), '.agents'), join(homedir(), '.pi')];
  if (cwd) bases.unshift(join(cwd, '.pi'), join(cwd, '.agents'));
  for (const base of bases) {
    const root = join(base, 'skills');
    if (!unlinked(root)) continue;
    const queue = [root];
    for (const dir of queue) {
      try {
        const file = join(dir, dir === root ? `${name}.md` : 'SKILL.md');
        const info = stat(file);
        if (info?.isFile() && (dir === root || basename(dir) === name)) return readFileSync(file, 'utf8').trim();
        if (info && dir !== root) continue; // Skills don't nest.
        for (const e of readdirSync(dir, { withFileTypes: true })) {
          if (e.isDirectory() && !e.name.startsWith('.') && e.name !== 'node_modules') queue.push(join(dir, e.name));
        }
      } catch { /* Missing or unreadable skill. */ }
    }
  }
  return `(Skill "${name}" not found)`;
}

function memory({ name, memory, tools, disallowedTools = [] }: Profile, cwd: string, effective?: string[]) {
  if (!valid(name)) throw Error('Unsafe agent name for memory');
  const root = memory === 'user' ? getAgentDir() : join(cwd, '.pi');
  let dir = join(root, memory === 'local' ? 'agent-memory-local' : 'agent-memory', name);
  const legacy = join(homedir(), '.pi', 'agent-memory', name);
  if (memory === 'user' && !stat(dir) && unlinked(legacy) && stat(legacy)?.isDirectory()) dir = legacy;
  const file = join(dir, 'MEMORY.md');
  if (!unlinked(file)) return '';
  const allowed = (name: string) => effective ? effective.includes(name) :
    !disallowedTools.some(t => t.toLowerCase() === name) && (!tools || tools.includes('*') || tools.includes(name));
  const mode = allowed('edit') || allowed('write') ? `Persistent memory: ${file} (first 200 lines)` : '(read-only)';
  const notes = !allowed('read') || !stat(file)?.isFile() ? [] : readFileSync(file, 'utf8').split('\n', 201);
  if (notes.length > 200) notes[200] = '... (truncated at 200 lines)';
  return ['# Agent Memory', `Memory scope: ${memory}`, mode, ...notes].join('\n');
}

export function prompt({ ctx, job, cwd, configCwd, worktreeBase }: ChildOptions, effective?: string[]): string {
  const { profile } = job;
  const { prompt: role, skills, name } = profile;
  const append = profile.promptMode === 'append';
  const parts = [append && (parent(ctx) || 'You are a general-purpose coding agent.'), `<active_agent name="${name}"/>`,
    !append && 'You are a pi coding agent sub-agent.', `# Environment\nWorking directory: ${cwd}\nPlatform: ${process.platform}`];
  if (worktreeBase) parts.push(`<worktree_isolation>\nYour working directory is an isolated git worktree copy of ${worktreeBase}.
Work only in ${cwd}, never in ${worktreeBase}, even if other instructions name that path.\n</worktree_isolation>`);
  if (role.trim()) parts.push(append ? `<agent_instructions>\n${role}\n</agent_instructions>` : role);
  const project = ctx.isProjectTrusted?.() === false ? undefined : configCwd;
  if (profile.memory && (project || profile.memory === 'user')) parts.push(memory(profile, configCwd, effective));
  if (!job.isolated && Array.isArray(skills)) {
    for (const id of skills.filter(valid)) parts.push(`# Preloaded Skill: ${id}\n${skill(id, project)}`);
  }
  return parts.filter(Boolean).join('\n\n');
}

export function inherited(job: Job): string {
  if (!job.isolated || !job.inheritContext || !job.parentHistory) return '';
  if (job.profile.disallowedTools?.includes('parent_history_file')) return '';
  const { manager, leaf, session } = job.parentHistory;
  if (!leaf || session !== manager.getSessionId() || manager.getEntry(leaf.id) !== leaf) return '';
  const parts: string[] = [];
  for (const m of buildSessionContext(manager.getBranch(leaf.id)).messages) {
    if (m.role === 'user' || m.role === 'assistant') {
      const text = contentText(m.content).trim();
      if (text) parts.push(`[${m.role === 'user' ? 'User' : 'Assistant'}]: ${text}`);
    } else if ((m.role === 'compactionSummary' || m.role === 'branchSummary') && m.summary) parts.push(`[Summary]: ${m.summary}`);
  }
  return parts.length ? `# Parent Conversation Context\n${parts.join('\n\n')}\n\n---\n# Your Task (below)\n` : '';
}
