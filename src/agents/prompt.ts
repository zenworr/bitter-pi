import { contentText } from '@earendil-works/pi-ai';
import { buildSessionContext } from '@earendil-works/pi-coding-agent';
import { walk } from '../shared/branch.ts';
import { evidence } from './history.ts';
import type { ChildOptions, Context, Job } from './types.ts';

// A forced prompt without Pi's cwd boundary is opaque. Never strip examples in project policy.
function parent(ctx: Context, text = ctx.getSystemPrompt()) {
  const end = text.lastIndexOf(`\n\n<cwd>\n${ctx.cwd.replaceAll('\\', '/')}\n</cwd>`);
  if (end < 0) return text;
  let head = text.slice(0, end).replace(/\n\n<model>\nYou are powered by the model [^\n]+\n<\/model>$/, '');
  const skills = head.lastIndexOf('\n\n<skills>\n');
  if (skills >= 0 && head.endsWith('</available_skills>\n</skills>')) head = head.slice(0, skills);
  if (!head.startsWith('You are a coding assistant running inside pi,')) return head;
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

export function identity({ job: { profile }, cwd }: ChildOptions) {
  return [`<active_agent name="${profile.name}"/>`,
    'You are a subagent running inside Pi. Your final answer is returned to the agent or program that started you.',
    `# Environment\nWorking directory: ${cwd}\nPlatform: ${process.platform}`].join('\n\n');
}

export function prompt({ ctx, job: { profile }, parentPrompt }: ChildOptions) {
  const role = profile.prompt;
  // Even an empty replacement must override Pi's default preamble.
  if (profile.promptMode !== 'append') return role || '<agent_instructions/>';
  const policy = parent(ctx, parentPrompt) || 'You are a general-purpose coding agent.';
  return role.trim() ? `${policy}\n\n<agent_instructions>\n${role}\n</agent_instructions>` : policy;
}

export function inherited(job: Job): string {
  if (!job.isolated || !job.inheritContext || !job.parentHistory) return '';
  const { manager, leaf, session } = job.parentHistory;
  if (!leaf || session !== manager.getSessionId() || manager.getEntry(leaf.id) !== leaf) return '';
  const parts: string[] = [];
  // Pi projects messages only from the latest retained range. Keep its exact
  // edit/summary semantics, without indexing the entire pre-compaction log.
  const path = [];
  let first: string | undefined;
  for (const entry of walk(manager, evidence(job.parentHistory))) {
    path.push(entry);
    if (entry.type === 'compaction') first ??= entry.firstKeptEntryId;
    if (entry.id === first) break; // A full cut keeps the compaction itself.
  }
  for (const m of buildSessionContext(path.reverse()).messages) {
    if (m.role === 'user' || m.role === 'assistant') {
      const text = contentText(m.content).trim();
      if (text) parts.push(`[${m.role === 'user' ? 'User' : 'Assistant'}]: ${text}`);
    } else if ((m.role === 'compactionSummary' || m.role === 'branchSummary') && m.summary) parts.push(`[Summary]: ${m.summary}`);
  }
  return parts.length ? `# Parent Conversation Context\n${parts.join('\n\n')}\n\n---\n# Your Task (below)\n` : '';
}
