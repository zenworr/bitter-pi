import type { ExtensionAPI, parseArgs, ToolDefinition } from '@earendil-works/pi-coding-agent';
import type { ChildResources, ExecutionInputs, JobInputs } from './inputs.ts';

export const builtins = ['read', 'bash', 'edit', 'write', 'grep', 'find', 'ls'];
const names = [...builtins, 'powershell'];

// Copy configuration at registration. Factories and the model runtime remain
// application-owned; changing grants requires a new root, not mutating a map.
function bindChildren({ agentDir, builtins, childExtensions, excludeTools }: ChildResources, maxConcurrent: number) {
  if (typeof agentDir !== 'string' || !agentDir || typeof builtins !== 'function') throw Error('Children require an agentDir and a builtins factory.');
  if (!Number.isSafeInteger(maxConcurrent) || maxConcurrent < 1) throw Error('maxConcurrent must be a positive integer.');
  return { agentDir, builtins, childExtensions: [...childExtensions], excludeTools: [...excludeTools] };
}

export function bindJobs(inputs: JobInputs): JobInputs {
  const { settings: { maxConcurrent }, localBash } = inputs;
  const bound = { ...bindChildren(inputs, maxConcurrent), settings: { maxConcurrent } };
  if (localBash === undefined) return bound;
  if (!localBash || typeof localBash !== 'object' || Array.isArray(localBash))
    throw Error('localBash requires a local process environment.');
  // spawn serializes NAME=value and can echo invalid values in its errors.
  const env = { ...localBash };
  for (const [name, value] of Object.entries(env)) {
    if (!name || /[=\0]/.test(name) || typeof value !== 'string' || value.includes('\0'))
      throw Error('localBash requires nonempty names without = and string values, both without NUL.');
  }
  return { ...bound, localBash: env };
}

export function bindInputs(inputs: ExecutionInputs): ExecutionInputs {
  const { modelRuntime, skills } = inputs;
  const { maxConcurrent, maxSubagentDepth, rememberAgents, reportUsage,
    widgetMode = 'off', showModel = false, showCost = false } = inputs.settings;
  const children = bindChildren(inputs, maxConcurrent);
  if (!modelRuntime) throw Error('Agents require a modelRuntime.');
  if (maxSubagentDepth !== null && (!Number.isSafeInteger(maxSubagentDepth) || maxSubagentDepth < 0))
    throw Error('maxSubagentDepth must be null or a nonnegative safe integer.');
  const profiles = structuredClone(new Map(inputs.profiles));
  for (const [name, profile] of profiles) {
    if (!name.trim() || name !== profile.name) throw Error(`Profile key must match its name: ${name}`);
    for (const tool of profile.tools ?? []) if (!names.includes(tool))
      throw Error(`Profile ${name} requested unknown built-in: ${tool}`);
  }
  return { ...children, modelRuntime, profiles, skills: skills && structuredClone(skills),
    settings: { maxConcurrent, maxSubagentDepth, rememberAgents, reportUsage, widgetMode, showModel, showCost } };
}

// SDK model sessions inherit Pi's turn and provider behavior. Resource paths,
// trust, shell commands, model selection and tool selection come from elsewhere.
export function executionSettings(settings: ReturnType<ExtensionAPI['getSettings']>) {
  const { images, codemode, compaction, retry, thinkingBudgets, transport, httpIdleTimeoutMs,
    websocketConnectTimeoutMs, steeringMode, followUpMode } = settings;
  return { images, codemode, compaction, retry, thinkingBudgets, transport, httpIdleTimeoutMs,
    websocketConnectTimeoutMs, steeringMode, followUpMode };
}

// Active names include model-only tools. A tool context also includes callable
// indirect operations, but not model-only declarations. Neither list is a factory.
export function capturedBuiltins(active: readonly string[], callable: readonly { name: string }[]) {
  return names.filter(name => active.includes(name) || callable.some(t => t.name === name));
}

// Pi CLI patterns treat only * as special.
function matches(name: string, pattern: string) {
  if (!pattern.includes('*')) return name === pattern;
  return new RegExp(`^${pattern.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replaceAll('*', '.*')}$`).test(name);
}

export function terminalSelection(cli: Partial<ReturnType<typeof parseArgs>>, defaults: readonly string[] = [],
  disallowedTools: readonly string[] = []) {
  const deny = new Set<string>();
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
  for (const name of disallowedTools) deny.add(name);
  for (const name of cli.excludeTools ?? []) deny.add(name);
  // --no-tools and --no-builtin-tools change the starting selection, not the final one.
  function selected(name: string, off = cli.noTools) {
    for (const pattern of deny) if (matches(name, pattern)) return false;
    if (allowlist) return allowlist.some(pattern => matches(name, pattern));
    return !off || cli.tools?.includes(`+${name}`) === true;
  }
  return { selected, deny, noTools };
}

// Share implementation resolution, not activation. Model sessions keep Pi's
// exposure rules; scripts use their launch-time positive callable snapshot.
export function resolveBuiltins(inputs: ChildResources | undefined, cwd: string, requested: readonly string[],
  excludeTools: readonly string[] = []) {
  const exclusions = [...excludeTools, ...(inputs?.excludeTools ?? [])];
  const deny = new Set(exclusions);
  const customTools: ToolDefinition[] = [];
  let supplied: readonly ToolDefinition[] | undefined;
  for (const name of names) {
    if (!requested.includes(name) || exclusions.some(pattern => matches(name, pattern))) {
      deny.add(name);
    } else if (inputs) {
      supplied ??= inputs.builtins(cwd);
      const tool = supplied.find(t => t.name === name);
      if (!tool) throw Error(`Host did not supply ${name} for this session.`);
      customTools.push(tool);
    }
  }
  return { customTools, excludeTools: [...deny] };
}
