import {
  type AgentSession, type ExtensionAPI, type ResourceLoader, createExtensionRuntime, DefaultResourceLoader,
  createCodemodeExtension, createMcpExtension, createToolSearchExtension,
} from '@earendil-works/pi-coding-agent';
import type { ChildOptions } from './types.ts';
import { identity, prompt, scopedRules } from './prompt.ts';
import { resolveBuiltins, terminalSelection } from '../shared/execution.ts';
import { onSessionClose } from '../shared/session-close.ts';
import { childResources } from '../shared/settings.ts';
import { describe, introduction } from '../system/index.ts';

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
  const { ctx, inputs, job: { profile, isolated, builtins: requested }, resetHistory } = o;
  const { loader, cli, disabled, applyFlags } = childResources(o, !inputs && ctx.isProjectTrusted(), !isolated && profile.extensions !== false);
  const { agentDir, settingsManager } = loader;
  const noSkills = !!inputs || profile.skills === false || cli.noSkills;
  const skills = profile.skills === false ? undefined : inputs?.skills;

  // Exclude from Pi's registry, not just the initial declarations: late registrations,
  // tool search, Code Mode and ctx.executeTool must all respect the same vetoes.
  const { deny, selected, noTools } = terminalSelection(cli, settingsManager.getSettings().defaultTools,
    o.job.excludeTools);
  if (o.job.parentHistory && !selected('history')) {
    o.job.parentHistory = undefined;
    o.job.inheritContext = false;
  }
  const injected = isolated ? [] : o.customTools.map(tool => tool.name);
  if (!isolated && (o.job.parentHistory || injected.includes('agent_run'))) injected.push('history');
  for (const name of reserved) if (!injected.includes(name)) deny.add(name);
  const { customTools, excludeTools } = resolveBuiltins(inputs, o.cwd, requested, [...deny]);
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
    ...loader, systemPromptOverride: () => systemPrompt, noSkills,
    skillsOverride: noSkills ? () => ({ skills: skills ? structuredClone([...skills]) : [], diagnostics: [] }) : undefined,
    extensionFactories: [
      ...(inputs ? disabled ? [] : inputs.childExtensions : [
        { name: 'codemode', builtin: true, replaceable: true, factory: createCodemodeExtension() },
        { name: 'tool-search', builtin: true, replaceable: true, factory: createToolSearchExtension() },
        { name: 'mcp', builtin: true, replaceable: true, factory: createMcpExtension() },
      ]),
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
  const [error] = resourceLoader.getExtensions().errors;
  if (inputs && error) throw Error(`Could not load extension ${error.path} for this agent: ${error.error}`);
  // Parked child sessions must never spend tokens warming a cache. Don't use
  // the setter: that would persist this child-only limit to the user's settings.
  const warming = settingsManager.getCacheWarmingMode.bind(settingsManager);
  settingsManager.getCacheWarmingMode = () => warming() === 'off' ? 'off' : 'streaming';
  // Preserve explicit opt-ins without declaring indirect operations. SDK
  // built-ins arrive as custom definitions, so Pi won't enable opt-ins itself.
  const modifiers = customTools.filter(t => t.defaultActive === false && o.job.activeTools.includes(t.name) &&
    (!t.exposure || t.exposure === 'direct' || t.exposure === 'model-only')).map(t => `+${t.name}`);
  if (inputs && !disabled && o.job.activeTools.includes('codemode')) modifiers.push('+codemode');
  return {
    agentDir, resourceLoader, settingsManager, excludeTools,
    customTools: [...customTools, ...o.customTools],
    // SDK definitions activate on registration according to their exposure. A
    // positive list would promote indirect operations or hide them altogether.
    noTools: inputs ? 'builtin' as const : noTools,
    tools: inputs ? (modifiers.length ? modifiers : undefined) : cli.tools ?? local,
    bind(child: AgentSession) {
      session = child;
      applyFlags(child.extensionRunner);
    },
    narrow(child: AgentSession) {
      if (inputs || noTools || (disabled && !cli.tools)) return;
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
