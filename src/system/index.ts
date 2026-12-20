import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  getDocsPath, getExamplesPath, getReadmePath, type ExtensionAPI, type NormalizedBuildSystemPromptOptions as Options,
} from '@earendil-works/pi-coding-agent';
import { branchHistory } from '../shared/history-note.ts';

export const introduction = `You are a coding agent running inside Pi. Complete the user's task accurately and efficiently. You decide how to organize the work and manage your time and context.`;

// Code Mode supplies its own documentation path when active.
const docs = `You can extend Pi with your own tools, extensions, skills and themes, or embed Pi in an application through its SDK.

Pi manual: ${getReadmePath()}
Documentation (docs/): ${getDocsPath()}
Examples (examples/): ${getExamplesPath()}

The paths below refer to these directories, not the working directory.
- Extensions: docs/extensions.md and examples/extensions/
- Skills: docs/skills.md
- Prompt templates: docs/prompt-templates.md
- Themes: docs/themes.md
- TUI components: docs/tui.md
- Keybindings: docs/keybindings.md
- SDK: docs/sdk.md
- Custom providers: docs/custom-provider.md
- Models: docs/models.md
- Packages: docs/packages.md
- Environment variables: docs/environment-variables.md
- MCP servers: docs/mcp.md`;

// Only replace known Pi instructions. Keep new guidelines and extension contributions.
const defaults = new Map([
  ['read', 'Use read to examine files instead of cat or sed.'],
  ['write', 'Use write only for new files or complete rewrites.'],
  ['edit', 'Use edit for targeted changes. Batch changes to one file in a single call.'],
  ['codemode', 'Use codemode to batch independent tool calls (Promise.allSettled), chain them, or filter large output, instead of many separate calls.'],
]);
const editGuideline = 'Each edits[].oldText must exactly and uniquely match the original file. Keep matches short and non-overlapping; merge nearby changes without including large unchanged regions.';
export const editConstraint = 'Each edits[].oldText must match exactly once in the original file. Matches must not overlap.';
const snippets: Record<string, string> = {
  read: 'Read file contents', bash: 'Execute bash commands (ls, grep, find, etc.)',
  edit: 'Make precise file edits with exact text replacement, including multiple disjoint edits in one call',
  write: 'Create or overwrite files', codemode: 'Run JavaScript that calls other tools',
};

// Pi loads the real file but reports the configured path, which can include symlinks.
const paths = new Map<string, string>();
function owns(path: string | undefined, extension: string) {
  if (!path) return false;
  const entry = fileURLToPath(new URL(`../../extensions/${extension}.ts`, import.meta.url));
  if (path === entry) return true;
  if (!paths.has(path)) {
    try { paths.set(path, realpathSync(path)); } catch { return false; }
  }
  return paths.get(path) === entry;
}

function capabilities(pi: ExtensionAPI, options: Options, child: boolean) {
  const active = options.selectedTools.filter(name => !options.hiddenTools.includes(name));
  const tools = new Map(pi.getAllTools().map(t => [t.name, t]));
  // Another package may own a tool with the same name.
  const has = (name: string, extension: string, names = active) => names.includes(name) && owns(tools.get(name)?.sourceInfo.path, extension);
  const parts: string[] = [];
  const code = active.includes('codemode') && tools.get('codemode')?.description.startsWith('Run JavaScript in a sandbox');
  if (code) parts.push('Code Mode runs JavaScript in a sandbox. Scripts can call tools concurrently, filter results before returning them and store values across calls on this branch.');
  const jobs = has('job_run', 'jobs') || (child && active.includes('job_run') && tools.get('job_run')?.sourceInfo.path === '<inline:child-scope>');
  if (jobs) {
    const work = code ? 'Bash commands or JavaScript programs' : 'Bash commands';
    parts.push(`Background jobs run ${work} independently of your conversation. Completion notices are optional.`);
  }
  // Child sessions receive their own delegation and process tools through the SDK.
  const injected = (name: string) => child && active.includes(name) && tools.get(name)?.sourceInfo.source === 'sdk';
  const agents = has('agent_run', 'agents') || injected('agent_run');
  if (agents) {
    parts.push('Subagents are separate Pi sessions with their own context, model and tools. They can work concurrently with you and retain their conversations across invocations.');
  }
  const control = (name: string) => has(name, 'agents') || has(name, 'jobs') || injected(name);
  const send = control('send'), wait = control('wait');
  const actions: string[] = [];
  if (control('processes')) actions.push(wait ? 'discover live peers' : 'discover live peers and inspect results');
  if (send) actions.push(wait ? 'exchange messages' : 'send messages');
  if (wait && !send) actions.push('receive messages');
  if (wait) actions.push('collect results');
  if (control('stop')) actions.push('cancel work');
  if (actions.length) {
    const list = actions.length === 1 ? actions[0] : `${actions.slice(0, -1).join(', ')} and ${actions.at(-1)}`;
    const peers = agents && jobs ? 'Agents and jobs' : 'Processes';
    parts.push(`${peers} have unique IDs. You can ${list}.` + (send ? ' Messages can wake the idle main session.' : ''));
  }
  if (has('session', 'session')) parts.push('You can inspect context usage, the automatic compaction threshold, elapsed time, token counts and estimated costs.');
  if (has('compact', 'session')) parts.push('You can compact your working context and continue the current task.');
  if ((has('history', 'history') || has('history', 'agents') || (child && active.includes('history'))) &&
      tools.get('history')?.description.startsWith(branchHistory)) {
    parts.push('The transcript of this conversation branch includes messages, tool calls and results from before compaction.');
  }
  if (has('archive', 'archive')) parts.push('You can access conversations saved across projects on this machine.');
  // Browser stays callable when Code Mode hides its declaration. Skip the hint if Pi already inlined its docs.
  const browser = tools.get('browser');
  if (browser && has('browser', 'browser', code ? options.selectedTools : active) &&
      !options.sections.codemode?.includes(browser.description)) {
    parts.push('You can inspect and control the user’s browser when access is enabled.');
  }

  const rules = new Set<string>();
  for (const name of active) {
    const builtin = tools.get(name)?.sourceInfo.source === 'builtin' || (code && name === 'codemode');
    const snippet = options.toolSnippets[name];
    if (snippet && (!builtin || snippet !== snippets[name])) parts.push(`${name}: ${snippet}`);
    for (const rule of options.toolGuidelines[name] ?? []) {
      if (builtin && rule === defaults.get(name)) continue;
      if (builtin && name === 'edit' && rule === editGuideline) {
        rules.add(editConstraint);
      } else rules.add(rule.trim());
    }
  }
  if (child) for (const rule of options.promptGuidelines) rules.add(rule.trim());
  if (rules.size) parts.push([...rules].filter(Boolean).map(rule => `- ${rule}`).join('\n'));
  return parts.join('\n\n');
}

// Append profiles inherit the preamble, not the tool sections after Pi's cwd boundary.
export function policy(options?: Options) {
  const rules = new Set(options?.promptGuidelines.map(s => s.trim()).filter(Boolean));
  return [introduction, ...Array.from(rules, s => '- ' + s),
    !options?.sections.docs && '<docs>\n' + docs + '\n</docs>'].filter(Boolean).join('\n\n');
}

// Pi reads these values after all before_agent_start handlers have selected tools
// and contributed guidelines. Later handlers can still replace either value.
function computed(target: object, key: string, get: () => string) {
  Object.defineProperty(target, key, {
    configurable: true, enumerable: true, get,
    set(value) { Object.defineProperty(this, key, { value, writable: true }); },
  });
}

export function describe(pi: ExtensionAPI, options: Options, child = false) {
  const original = options.customPrompt;
  const render = () => policy(options);
  if (!child) computed(options, 'customPrompt', render);
  if (!('bitter_pi' in options.sections)) computed(options.sections, 'bitter_pi', () => {
    const active = child ? options.customPrompt === original : Object.getOwnPropertyDescriptor(options, 'customPrompt')?.get === render;
    return active ? capabilities(pi, options, child) : '';
  });
}
