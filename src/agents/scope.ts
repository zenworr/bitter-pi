import { registerSessionResourceCleanup } from '@earendil-works/pi-ai';
import {
  type AgentSession, type ExtensionAPI, type ResourceLoader, createExtensionRuntime, DefaultResourceLoader, SettingsManager,
  createCodemodeExtension, createMcpExtension, createToolSearchExtension, getAgentDir, parseArgs,
} from '@earendil-works/pi-coding-agent';
import type { ChildOptions } from './types.ts';
import { prompt, scopedRules } from './prompt.ts';
import { exclusions, legacyExcludes } from '../shared/exclusions.ts';
import { builtins } from './profiles.ts';
import { describe, editConstraint, introduction } from '../system/index.ts';

const reserved = ['agent_run', 'processes', 'send', 'wait', 'stop'];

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
  const settingsManager = SettingsManager.create(ctx.cwd, agentDir, { projectTrusted: ctx.isProjectTrusted() });
  const disabled = isolated || profile.extensions === false || cli.noExtensions;
  const noSkills = isolated || profile.skills === false || cli.noSkills;
  const disabledBuiltinExtensions = (cli.extensions ?? []).flatMap(entry =>
    entry.startsWith('-builtin:') ? [entry.slice('-builtin:'.length)] : []);
  if (cli.noMcp) disabledBuiltinExtensions.push('mcp');

  // Exclude from Pi's registry, not just the initial declarations: late registrations,
  // tool search, Code Mode and ctx.executeTool must all respect the same vetoes.
  const deny = new Set<string>();
  const defaults = settingsManager.getSettings().defaultTools ?? [];
  for (const entry of defaults) {
    if (entry.startsWith('-')) deny.add(entry.slice(1));
    if (entry.startsWith('+')) deny.delete(entry.slice(1));
  }
  for (const entry of cli.tools ?? []) if (entry.startsWith('-')) deny.add(entry.slice(1));
  for (const name of profile.disallowedTools ?? []) deny.add(name);
  for (const name of exclusions([...deny])) deny.add(name);
  for (const name of cli.excludeTools ?? []) deny.add(name);
  for (const name of legacyExcludes) deny.add(name);
  const injected = isolated ? [] : o.customTools.map(tool => tool.name);
  if (!isolated && (o.job.parentHistory || injected.includes('agent_run'))) injected.push('history');
  for (const name of reserved) if (!injected.includes(name)) deny.add(name);
  const requested = profile.tools ?? builtins;
  for (const name of [...builtins, 'powershell']) if (cli.noBuiltinTools || !requested.includes(name)) deny.add(name);
  const local = [...requested, ...injected].filter(name => !deny.has(name));
  if (disabled) systemPrompt = scopedRules(systemPrompt, o.parentTools, local);
  // Isolated sessions have no gate hook to supply the built-in edit constraint.
  const allowsEdit = !cli.tools || cli.tools.some(t => t === 'edit' || /^[+-]/.test(t));
  if (isolated && o.parentTools?.some(t => t.name === 'edit') && systemPrompt.startsWith(introduction + '\n\n') &&
      !cli.noTools && allowsEdit && local.includes('edit')) {
    systemPrompt += '\n\n' + editConstraint;
  }

  let session: AgentSession;
  let unsubscribe: (() => void) | undefined;
  function gate(pi: ExtensionAPI) {
    o.install?.(pi);
    if (o.parentTools) pi.on('before_agent_start', ({ systemPromptOptions: opts }) => {
      // System keeps capabilities after the cwd boundary. Rebuild them for the child’s own tools.
      if (opts.customPrompt?.startsWith(introduction + '\n\n')) describe(pi, opts, true);
      else if (opts.customPrompt) opts.customPrompt = scopedRules(opts.customPrompt, o.parentTools, opts.selectedTools);
    });
    pi.on('agent_end', resetHistory);
    pi.on('session_tree', resetHistory);
    pi.on('session_shutdown', () => { unsubscribe?.(); return resetHistory(); });
    pi.on('tool_call', ({ toolName }) => {
      const effective = session.getToolDefinition(toolName);
      if (!effective || effective.exposure === 'hidden')
        return { block: true, reason: `Tool "${toolName}" is not available to this subagent.` };
    });
  }
  const resourceLoader = isolated ? isolatedLoader(systemPrompt) : new DefaultResourceLoader({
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
    ],
  });
  await resourceLoader.reload();
  // Parked child sessions must never spend tokens warming a cache. Don't use
  // the setter: that would persist this child-only limit to the user's settings.
  const warming = settingsManager.getCacheWarmingMode.bind(settingsManager);
  settingsManager.getCacheWarmingMode = () => warming() === 'off' ? 'off' : 'streaming';
  return {
    resourceLoader, settingsManager, excludeTools: [...deny],
    tools: cli.noTools ? [] : cli.tools ?? (disabled ? local : undefined),
    bind(child: AgentSession) {
      session = child;
      unsubscribe = registerSessionResourceCleanup(id => {
        if (id !== undefined && id !== child.sessionId) return;
        unsubscribe?.();
        void resetHistory().catch(() => {});
      });

    },
    narrow(child: AgentSession) {
      if (disabled && !cli.tools) return;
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
