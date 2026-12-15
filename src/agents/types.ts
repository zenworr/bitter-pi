import type { AgentSession, ExtensionContext, ToolDefinition } from '@earendil-works/pi-coding-agent';
import type { Model, Usage } from '@earendil-works/pi-ai';
import type { HistoryAnchor } from './history.ts';

export type Context = ExtensionContext;
type ThinkingLevel = AgentSession['thinkingLevel'];
export type Selection = boolean | string[];
export type AgentModel = Model<any>;
export type Args = {
  prompt: string; description: string; subagent_type?: string; name?: string; model?: string; resume?: string;
  thinking?: ThinkingLevel; max_minutes?: number; run_in_background?: boolean; isolated?: boolean;
  inherit_context?: boolean; isolation?: 'worktree' | 'off'; disallowedTools?: string[]; maxTurns?: number;
};
export interface Profile {
  name: string; description: string; prompt: string; path?: string; color?: string; enabled?: boolean;
  model?: string | string[]; thinking?: ThinkingLevel; tools?: string[]; disallowedTools?: string[];
  extensions?: Selection; excludeExtensions?: string[]; skills?: Selection; allowedSubagents?: 'all' | string[];
  promptMode?: 'append' | 'replace'; maxTurns?: number; runInBackground?: boolean; inheritContext?: boolean;
  isolated?: boolean; isolation?: 'worktree' | 'off'; cacheRetention?: 'short' | 'long' | 'none';
  persistSession?: boolean; sessionDir?: string; memory?: 'user' | 'project' | 'local';
}
export interface Settings {
  maxConcurrent: number; maxConcurrentForeground: number; maxConcurrentNested: number; maxSubagentDepth: number;
  defaultMaxTurns: number; graceTurns: number; headlessWaitMinutes: number; defaultJoinMode: 'async' | 'smart' | 'group';
  backgroundByDefault: boolean; worktreeIsolation: boolean; rememberAgents: boolean; sessionLayout: 'per-parent' | 'flat';
  disableDefaultAgents: boolean; strictAgentFiles: boolean; fallbackSubagent?: string; packageAgents?: Selection;
  agentMentions: 'direct' | 'off'; fleetView: boolean; widgetMode: 'all' | 'background' | 'off';
  showModel: boolean; showCost: boolean; reportUsage: boolean; scopeModels: boolean;
  cacheRetention: 'inherit' | 'none' | 'long' | 'short'; toolDescriptionMode: 'full' | 'compact' | 'custom';
}
export type State = 'queued' | 'running' | 'completed' | 'stopped' | 'steered' | 'aborted' | 'error';
export interface RecordData {
  id: string; handle?: string; alias?: string; type: string; description: string; status: State;
  startedAt: number; completedAt?: number; result?: string; error?: string; partial?: boolean;
  stopReason?: string; modelStopReason?: string; limit?: 'time' | 'turns'; stoppedByCaller?: boolean;
  sessionFile?: string; sessionLeaf?: string; worktreeLost?: boolean; outputFile?: string; background?: boolean;
  isolated?: boolean; interrupted?: boolean; disallowedTools?: string[]; cwd?: string;
}
export interface Job extends RecordData {
  owner?: Job; depth: number; anchor: string | null; toolCallId?: string; profile: Profile;
  session?: AgentSession; model?: AgentModel; thinking?: ThinkingLevel; parentHistory?: HistoryAnchor;
  isolated: boolean; inheritContext: boolean; maxMinutes?: number; maxTurns?: number;
  toolUses: number; turns: number; lastTool?: string; usage?: Usage; ownUsage?: Usage;
  controller: AbortController; done: Promise<void>; settled: boolean; consumed: boolean; detached?: () => void;
  abandoned?: Promise<unknown>; steering: string[]; files: ReturnType<typeof import('./history.ts').historyFiles>;
  started: Promise<void>;
}
export type Bridge = {
  open(): void; close(): void;
  poll(): { message: Parameters<AgentSession['sendCustomMessage']>[0] } | { changed: Promise<void> } | undefined;
};
export type ChildOptions = {
  ctx: Context; job: Job; settings: Settings; cwd: string; configCwd: string; worktreeBase?: string;
  resumeFile?: string; customTools: ToolDefinition[]; resetHistory: () => Promise<void>;
  parentTools?: Pick<ToolDefinition, 'name' | 'promptGuidelines'>[];
};
