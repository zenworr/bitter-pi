import type { AgentSession, ExtensionContext, ToolDefinition } from '@earendil-works/pi-coding-agent';
import type { Model, Usage } from '@earendil-works/pi-ai';
import type { JobBridge, Lineage } from '../shared/children.ts';
import type { HistoryAnchor } from './history.ts';

export type Context = ExtensionContext;
type ThinkingLevel = AgentSession['thinkingLevel'];
export type AgentModel = Model<any>;
export type Args = {
  prompt: string; description: string; subagent_type?: string; name?: string; model?: string; resume?: string;
  thinking?: ThinkingLevel; max_minutes?: number; run_in_background?: boolean; isolated?: boolean;
  inherit_context?: boolean;
};
export interface Profile {
  name: string; description: string; prompt: string; path?: string; enabled?: boolean;
  model?: string | string[]; thinking?: ThinkingLevel; tools?: string[]; disallowedTools?: string[];
  extensions?: boolean; skills?: boolean; allowedSubagents?: 'all' | string[];
  promptMode?: 'append' | 'replace'; runInBackground?: boolean; inheritContext?: boolean;
  isolated?: boolean; persistSession?: boolean;
}
export interface Settings {
  maxConcurrent: number; maxSubagentDepth: number; headlessWaitMinutes: number;
  backgroundByDefault: boolean; rememberAgents: boolean; reportUsage: boolean;
  widgetMode: 'all' | 'background' | 'off'; showModel: boolean; showCost: boolean;
}
export type State = 'queued' | 'running' | 'completed' | 'stopped' | 'steered' | 'aborted' | 'error';
export interface RecordData {
  id: string; handle?: string; type: string; description: string; status: State;
  startedAt: number; completedAt?: number; result?: string; error?: string; partial?: boolean;
  stopReason?: string; modelStopReason?: string; limit?: 'time'; stoppedByCaller?: boolean;
  sessionFile?: string; sessionLeaf?: string; background?: boolean;
  usage?: Usage; ownUsage?: Usage; toolUses?: number;
  isolated?: boolean; interrupted?: boolean;
}
export interface ProgramOwner {
  program: true; lineage: Lineage; files: Job['files']; settled: boolean; completedAt?: number;
}
export type Owner = Job | ProgramOwner;
export interface Job extends RecordData {
  program?: false; owner?: Owner; lineage: Lineage; readonly anchor: string | null; profile: Profile;
  bridge?: JobBridge; session?: AgentSession; model?: AgentModel; thinking?: ThinkingLevel; parentHistory?: HistoryAnchor;
  isolated: boolean; inheritContext: boolean; maxMinutes?: number;
  toolUses: number; turns: number; lastTool?: string;
  runTools?: number; runTokens?: number; contextPercent?: number;
  controller: AbortController; done: Promise<void>; settled: boolean; consumed: boolean; detached?: () => void;
  abandoned?: Promise<unknown>; steering: string[]; files: ReturnType<typeof import('./history.ts').historyFiles>;
  started: Promise<void>;
}
export type ChildOptions = {
  ctx: Context; job: Job; settings: Settings; cwd: string;
  resumeFile?: string; customTools: ToolDefinition[]; resetHistory: () => Promise<void>;
  parentPrompt?: string;
  parentTools?: Pick<ToolDefinition, 'name' | 'promptGuidelines'>[];
};
