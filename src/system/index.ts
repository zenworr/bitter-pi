import {
  getDocsPath, getExamplesPath, getReadmePath, SettingsManager,
  type ExtensionAPI, type ExtensionContext, type NormalizedBuildSystemPromptOptions as Options,
} from '@earendil-works/pi-coding-agent';
import { meterAllowed, sessionStatus, workSource } from '../shared/meter.ts';
import { correction, replayFacts } from '../shared/compaction-facts.ts';
import { branchHistory } from '../shared/history-note.ts';
import { isCodeMode, owns } from '../shared/loadout.ts';

export const introduction = `You are a coding agent running inside Pi. Complete the user's task accurately and efficiently. You decide how to organize the work and manage your time and context.`;

// Code Mode supplies its own documentation path when active.
const docs = `You can extend Pi with your own tools, extensions, skills and themes, or embed Pi in an application through its SDK.

Pi manual: ${getReadmePath()}
Documentation (docs/): ${getDocsPath()}
Examples (examples/): ${getExamplesPath()}

Extensions: docs/extensions.md and examples/extensions/ under the directories above.`;

// Only replace known Pi instructions. Keep new guidelines and extension contributions.
const defaults = new Map([
  ['Use read to examine files instead of cat or sed.', 'read'],
  ['Use write only for new files or complete rewrites.', 'write'],
  ['Use edit for targeted changes. Batch changes to one file in a single call.', 'edit'],
  ['Each edits[].oldText must exactly and uniquely match the original file. Keep matches short and non-overlapping; merge nearby changes without including large unchanged regions.', 'edit'],
  ['Use codemode to batch independent tool calls (Promise.allSettled), chain them, or filter large output, instead of many separate calls.', 'codemode'],
]);
const snippets: Record<string, string> = {
  read: 'Read file contents', bash: 'Execute bash commands (ls, grep, find, etc.)',
  edit: 'Make precise file edits with exact text replacement, including multiple disjoint edits in one call',
  grep: 'Search file contents for patterns (respects .gitignore)', find: 'Find files by glob pattern (respects .gitignore)',
  ls: 'List directory contents', powershell: 'Execute PowerShell commands',
  write: 'Create or overwrite files', codemode: 'Run JavaScript that calls other tools',
};

function capabilities(pi: ExtensionAPI, options: Options, child: boolean) {
  const active = options.selectedTools.filter(name => !options.hiddenTools.includes(name));
  const tools = new Map(pi.getAllTools().map(t => [t.name, t]));
  // Another package may own a tool with the same name.
  const has = (name: string, names = active) => names.includes(name) && owns(tools.get(name));
  const parts: string[] = [];
  const code = active.includes('codemode') && isCodeMode(tools.get('codemode'));
  if (code) parts.push('Code Mode runs JavaScript in a sandbox. Scripts can call tools concurrently, filter results before returning them and store values across calls on this branch.');
  const jobs = has('job_run');
  if (jobs) {
    const work = code ? 'Bash commands or JavaScript programs' : 'Bash commands';
    parts.push(`Background jobs run ${work} independently of your conversation. Completion notices are optional.`);
  }
  const agents = has('agent_run');
  if (agents) {
    parts.push('Subagents are separate Pi sessions with their own context, model and tools. They can work concurrently with you and retain their conversations across invocations.');
  }
  const send = has('send'), wait = has('wait');
  const actions: string[] = [];
  if (has('processes')) actions.push(wait ? 'discover live peers' : 'discover live peers and inspect results');
  if (send) actions.push(wait ? 'exchange messages' : 'send messages');
  if (wait && !send) actions.push('receive messages');
  if (wait) actions.push('collect results');
  if (has('stop')) actions.push('cancel work');
  if (actions.length) {
    const list = actions.length === 1 ? actions[0] : `${actions.slice(0, -1).join(', ')} and ${actions.at(-1)}`;
    const peers = agents && jobs ? 'Agents and jobs' : 'Processes';
    parts.push(`${peers} have unique IDs. You can ${list}.` + (send ? ' Messages can wake the idle main session.' : ''));
  }
  if (has('session')) parts.push('You can inspect context usage, the automatic compaction threshold, elapsed time, token counts and estimated costs.');
  if (has('compact')) parts.push('You can compact your working context and continue the current task.');
  if (has('history') && tools.get('history')?.description.startsWith(branchHistory)) {
    parts.push('The transcript of this conversation branch includes messages, tool calls and results from before compaction.');
  }
  if (has('archive')) parts.push('You can access conversations saved across projects on this machine.');
  // These stay callable when Code Mode hides their declarations. Skip the hint if Pi already inlined their docs.
  for (const [name, target] of [['browser', 'browser'], ['computer', 'desktop']]) {
    const tool = tools.get(name);
    if (tool && has(name, code ? options.selectedTools : active) && !options.sections.codemode?.includes(tool.description)) {
      parts.push(`You can inspect and control the user’s ${target} when access is enabled.`);
    }
  }

  const rules = new Set<string>();
  for (const name of active) {
    const builtin = tools.get(name)?.sourceInfo.source === 'builtin' || (code && name === 'codemode');
    const snippet = options.toolSnippets[name];
    if (snippet && (!builtin || snippet !== snippets[name])) parts.push(`${name}: ${snippet}`);
    for (const rule of options.toolGuidelines[name] ?? []) {
      if (builtin && defaults.get(rule) === name) continue;
      rules.add(rule.trim());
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

const reading = 'After each turn, [Pi] ctx shows estimated tokens used (including tool results) / context window. If tools ran, tools +18k/2m18s means their results added about 18,000 tokens and the whole batch took 2 min 18 s. The UTC timestamp marks the end of the turn. ? means unknown.';

function compaction(pi: ExtensionAPI, model: ExtensionContext['model']) {
  const settings = SettingsManager.inMemory({ compaction: pi.getSettings().compaction });
  const { enabled, reserveTokens, keepRecentTokens } = settings.getCompactionSettings(model);
  const tokens = (n: number) => n.toLocaleString('en-US') + ' tokens';
  const automatic = !enabled ? 'Automatic compaction is disabled.'
    : model?.api === 'pi-virtual' ? `Pi automatically compacts above the routed model’s context window minus ${tokens(reserveTokens)}.`
    : model && model.contextWindow > 0 ? `Pi automatically compacts above ${tokens(model.contextWindow - reserveTokens)}.`
    : 'Automatic compaction is enabled.';
  const retention = keepRecentTokens === 0 ? 'Compaction summarizes older messages. The recent-message retention target is 0 tokens.'
    : `Compaction summarizes older messages while keeping approximately ${tokens(keepRecentTokens)} of recent messages verbatim.`;
  return `${automatic} ${retention}`;
}

export function describe(pi: ExtensionAPI, options: Options, ctx: ExtensionContext, child?: 'append' | 'profile') {
  const original = options.customPrompt;
  const render = () => policy(options);
  if (!child) computed(options, 'customPrompt', render);
  const active = () => options.forceSystemPrompt === undefined && (child ? options.customPrompt === original
    : Object.getOwnPropertyDescriptor(options, 'customPrompt')?.get === render);
  if (child !== 'profile' && !('bitter_pi' in options.sections))
    computed(options.sections, 'bitter_pi', () => active() ? capabilities(pi, options, !!child) : '');
  if ('bitter_compaction' in options.sections) return;
  const session = sessionStatus(pi, ctx) !== undefined;
  if (child === 'profile' && !session) return;
  const work = session && workSource(pi, ctx)
    ? ' “running” counts jobs and other agents on this branch at turn end. “+1 queued” means one more agent waiting to start.' : '';
  const facts = () => active() ? compaction(pi, ctx.model) + (session && meterAllowed(ctx) ? '\n\n' + reading + work : '') : '';
  computed(options.sections, 'bitter_compaction', facts);

  let pending: string | undefined;
  const project = pi.on('context_with_system', ({ messages }) => {
    if (!active() || Object.getOwnPropertyDescriptor(options.sections, 'bitter_compaction')?.get !== facts) return;
    pending = replayFacts(messages, `<bitter_compaction>\n${facts()}\n</bitter_compaction>`);
  });
  const stamp = pi.on('message_end', ({ message }) => {
    if (pending && message.role === 'assistant') return { message: { ...message, [correction]: pending } };
  });
  const settled = pi.on('agent_settled', () => { project(); stamp(); settled(); });
}
