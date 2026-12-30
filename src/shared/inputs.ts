import type { AgentSession, ExtensionFactory, ModelRuntime, Skill, ToolDefinition } from '@earendil-works/pi-coding-agent';

type ThinkingLevel = AgentSession['thinkingLevel'];
export interface Profile {
  name: string; description: string; prompt: string; path?: string; enabled?: boolean;
  model?: string | string[]; thinking?: ThinkingLevel; tools?: string[]; disallowedTools?: string[];
  extensions?: boolean; skills?: boolean; allowedSubagents?: 'all' | string[];
  promptMode?: 'append' | 'replace'; inheritContext?: boolean;
  isolated?: boolean; persistSession?: boolean;
}
export interface AgentSettings {
  maxConcurrent: number; maxSubagentDepth: number | null;
  rememberAgents: boolean; reportUsage: boolean;
}
export interface Presentation {
  widgetMode: 'all' | 'off'; showModel: boolean; showCost: boolean;
}

export type Settings = AgentSettings & Partial<Presentation>;

export interface ChildResources {
  agentDir: string;
  /** Fresh implementations available to descendants, independent of the root's active selection. */
  builtins: (cwd: string) => readonly ToolDefinition<any, any, any>[];
  /** Application extensions, not the root Agents or Jobs controllers. */
  childExtensions: readonly ExtensionFactory[];
  /** Host exclusions across the tree, not the root's unselected built-ins. */
  excludeTools: readonly string[];
}

/** A script takes its callable tools and registry from the creator. */
export interface JobInputs extends ChildResources {
  settings: { maxConcurrent: number };
  /** Permit local Bash jobs with this environment. No OS isolation. */
  localBash?: Readonly<Record<string, string>>;
}

/** Supply this object to both controllers together. Only Jobs reads localBash. */
export interface ExecutionInputs extends JobInputs {
  profiles: ReadonlyMap<string, Profile>;
  settings: Settings;
  modelRuntime: ModelRuntime;
  /** Pi skill descriptors for non-isolated agents. A reader must be supplied separately. */
  skills?: readonly Skill[];
}
