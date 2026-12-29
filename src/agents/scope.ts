import {
  type AgentSession, type ExtensionAPI, type ResourceLoader, createExtensionRuntime, DefaultResourceLoader,
  createCodemodeExtension, createMcpExtension, createToolSearchExtension, getAgentDir, parseArgs,
} from '@earendil-works/pi-coding-agent';
import type { ChildOptions } from './types.ts';
import { identity, prompt, scopedRules } from './prompt.ts';
import { builtins } from './profiles.ts';
import { onSessionClose } from '../shared/session-close.ts';
import { childSettings } from '../shared/settings.ts';
import { describe, introduction } from '../system/index.ts';

const reserved = ['agent_run', 'processes', 'send', 'wait', 'stop'];

// Pi's CLI patterns treat only * as special. Isolated handoffs have no tool registry.
function matches(name: string, pattern: string) {
  if (!pattern.includes('*')) return name === pattern;
  return new RegExp(`^${pattern.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replaceAll('*', '.*')}$`).test(name);
}

// DefaultResourceLoader resolves packages even when all discovery is disabled.
// An isolated child needs only its prompt and its own unbound extension runtime.
function isolatedLoader(systemPrompt: string): ResourceLoader {
  let extensions: ReturnType<ResourceLoader['getExtensions']>;
  return {
    getExtensions: () => extensions,
    getSkills: () => ({ skills: [], diagnostics: [] }), getPrompts: () => ({ prompts: [], diagnostics: [] }),
    getThemes: () => ({ themes: [], diagnostics: [] }), getAgentsFiles: () => ({ agentsFiles: [] }),
    getSystemPrompt: () => systemPrompt, getSystemPromptSource: () => undefined,
    getAppendSystemPrompt: () => [], getAppendSystemPromptSources: () => [],
    extendResources() {},
    async reload() { extensions = { extensions: [], errors: [], runtime: createExtensionRuntime() }; },
  };
}

export async function scope(o: ChildOptions, systemPrompt = prompt(o)) {
  const { ctx, job: { profile, isolated }, resetHistory } = o;
  const cli = parseArgs(process.argv.slice(2));
  const agentDir = getAgentDir();
  const disabled = isolated || profile.extensions === false || cli.noExtensions;
  const settingsManager = childSettings(ctx.cwd, agentDir, ctx.isProjectTrusted(), disabled ? undefined : o.rootEvents);
  const noSkills = isolated || profile.skills === false || cli.noSkills;
  const disabledBuiltinExtensions = (cli.extensions ?? []).flatMap(entry =>
    entry.startsWith('-builtin:') ? [entry.slice('-builtin:'.length)] : []);
  if (cli.noMcp) disabledBuiltinExtensions.push('mcp');

  // Exclude from Pi's registry, not just the initial declarations: late registrations,
  // tool search, Code Mode and ctx.executeTool must all respect the same vetoes.
  const deny = new Set<string>();
  const defaults = settingsManager.getSettings().defaultTools ?? [];
  const noTools = cli.noTools ? 'all' as const : cli.noBuiltinTools ? 'builtin' as const : undefined;
  const allowlist = cli.tools?.some(entry => /^[+-]/.test(entry)) ? undefined : cli.tools;
  for (const entry of [...defaults, ...(cli.tools ?? [])]) {
    if (entry.startsWith('-')) deny.add(entry.slice(1));
    if (entry.startsWith('+')) deny.delete(entry.slice(1));
  }
  // A replacement --tools selection overrides matching default negatives, not explicit vetoes.
  if (allowlist) for (const name of deny) {
    if (allowlist.some(pattern => matches(name, pattern))) deny.delete(name);
  }
  for (const name of profile.disallowedTools ?? []) deny.add(name);
  for (const name of cli.excludeTools ?? []) deny.add(name);
  // --no-tools and --no-builtin-tools change the starting selection, not the final one.
  function selected(name: string, off = cli.noTools) {
    for (const pattern of deny) if (matches(name, pattern)) return false;
    if (allowlist) return allowlist.some(pattern => matches(name, pattern));
    return !off || cli.tools?.includes(`+${name}`);
  }
  if (o.job.parentHistory && !selected('history')) {
    o.job.parentHistory = undefined;
    o.job.inheritContext = false;
  }
  const injected = isolated ? [] : o.customTools.map(tool => tool.name);
  if (!isolated && (o.job.parentHistory || injected.includes('agent_run'))) injected.push('history');
  for (const name of reserved) if (!injected.includes(name)) deny.add(name);
  const requested = profile.tools ?? builtins;
  for (const name of [...builtins, 'powershell'])
    if (!requested.includes(name) || (cli.noBuiltinTools && !selected(name, true))) deny.add(name);
  const local = disabled ? [...requested, ...injected].filter(name => selected(name)) : undefined;
  if (local) systemPrompt = scopedRules(systemPrompt, o.parentTools, local);

  // Pi puts sections after cwd, outside the policy inherited by agents and
  // JavaScript jobs. Isolated sessions have no hooks or delegation.
  const current = identity(o);
  function identify(pi: ExtensionAPI) {
    pi.on('before_agent_start', ({ systemPromptOptions: opts }) => { opts.sections.bitter_agent = current; });
  }
  let session: AgentSession;
  function gate(pi: ExtensionAPI) {
    o.install?.(pi);
    if (o.parentTools || !disabled) pi.on('before_agent_start', ({ systemPromptOptions: opts }, ctx) => {
      // System keeps capabilities after the cwd boundary. Rebuild them for the child’s own tools.
      if (o.parentTools && opts.customPrompt?.startsWith(introduction + '\n\n')) return describe(pi, opts, ctx, 'append');
      if (o.parentTools && opts.customPrompt) opts.customPrompt = scopedRules(opts.customPrompt, o.parentTools, opts.selectedTools);
      // A replacement profile still needs the legend for its own Session readings.
      if (!disabled && opts.customPrompt === systemPrompt) describe(pi, opts, ctx, 'profile');
    });
    pi.on('agent_settled', resetHistory);
    pi.on('session_tree', resetHistory);
    onSessionClose(pi, resetHistory);
    pi.on('tool_call', ({ toolName }) => {
      const effective = session.getToolDefinition(toolName);
      if (!effective || effective.exposure === 'hidden')
        return { block: true, reason: `Tool "${toolName}" is not available to this subagent.` };
    });
  }
  const resourceLoader = isolated ? isolatedLoader(`${systemPrompt}\n\n${current}`) : new DefaultResourceLoader({
    cwd: ctx.cwd, agentDir, settingsManager,
    systemPrompt: '', systemPromptOverride: () => systemPrompt, appendSystemPrompt: [],
    noContextFiles: true, noPromptTemplates: true, noThemes: true, noSkills,
    skillsOverride: noSkills ? () => ({ skills: [], diagnostics: [] }) : undefined,
    noExtensions: disabled, disabledBuiltinExtensions,
    extensionFactories: [
      { name: 'codemode', builtin: true, replaceable: true, factory: createCodemodeExtension() },
      { name: 'tool-search', builtin: true, replaceable: true, factory: createToolSearchExtension() },
      { name: 'mcp', builtin: true, replaceable: true, factory: createMcpExtension() },
      { name: 'child-scope', hidden: true, factory: gate },
      { name: 'child-identity', hidden: true, factory: identify },
    ],
    // Configured handlers can freeze event.systemPrompt. Supply identity before
    // they render it, without moving the tool, delivery or policy hooks.
    extensionsOverride(base) {
      const list = base.extensions;
      const index = list.findIndex(ext => ext.path === '<inline:child-identity>');
      if (index > 0) list.unshift(...list.splice(index, 1));
      return base;
    },
  });
  await resourceLoader.reload();
  // Parked child sessions must never spend tokens warming a cache. Don't use
  // the setter: that would persist this child-only limit to the user's settings.
  const warming = settingsManager.getCacheWarmingMode.bind(settingsManager);
  settingsManager.getCacheWarmingMode = () => warming() === 'off' ? 'off' : 'streaming';
  return {
    resourceLoader, settingsManager, excludeTools: [...deny],
    noTools, tools: cli.tools ?? local,
    bind(child: AgentSession) { session = child; },
    narrow(child: AgentSession) {
      if (noTools || (disabled && !cli.tools)) return;
      const active = new Set(child.getActiveToolNames());
      // Only add requested built-ins, never reactivate an extension's hidden tools.
      const missing = requested.filter(name => {
        if (active.has(name) || deny.has(name)) return false;
        const tool = child.getToolDefinition(name);
        return tool && tool.defaultActive !== false && (!tool.exposure || tool.exposure === 'direct' || tool.exposure === 'model-only');
      });
      if (missing.length) child.setActiveToolsByName([...active, ...missing]);
    },
  };
}
