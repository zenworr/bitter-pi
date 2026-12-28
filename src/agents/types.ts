import type { AgentSession, ExtensionAPI, ExtensionContext, ToolDefinition } from '@earendil-works/pi-coding-agent';
import type { Model, Usage } from '@earendil-works/pi-ai';
import type { Lineage, ProgramCreator } from '../shared/children.ts';
import type { HistoryAnchor } from './history.ts';

export type Context = ExtensionContext;
type ThinkingLevel = AgentSession['thinkingLevel'];
export type AgentModel = Model<any>;
export type Args = {
  prompt: string; description: string; subagent_type?: string; name?: string; model?: string; resume?: string;
  thinking?: ThinkingLevel; notify?: boolean; isolated?: boolean;
  inherit_context?: boolean;
};
export interface Profile {
  name: string; description: string; prompt: string; path?: string; enabled?: boolean;
  model?: string | string[]; thinking?: ThinkingLevel; tools?: string[]; disallowedTools?: string[];
  extensions?: boolean; skills?: boolean; allowedSubagents?: 'all' | string[];
  promptMode?: 'append' | 'replace'; inheritContext?: boolean;
  isolated?: boolean; persistSession?: boolean;
}
export interface Settings {
  maxConcurrent: number; maxSubagentDepth: number | null;
  rememberAgents: boolean; reportUsage: boolean;
  widgetMode: 'all' | 'off'; showModel: boolean; showCost: boolean;
}
// 'aborted' and limit: 'time' appear only in records saved before time limits were removed.
export type State = 'queued' | 'running' | 'completed' | 'unknown' | 'stopped' | 'aborted' | 'error';
export interface RecordData {
  id: string; handle?: string; type: string; description: string; status: State;
  createdAt?: number; invokedAt?: number; invocation?: number; parentId?: string; parentInvocation?: number;
  workDir?: string; modelId?: string; thinking?: ThinkingLevel; notify?: boolean;
  startedAt?: number; completedAt?: number; result?: string; earlierAnswers?: string[]; error?: string; partial?: boolean;
  stopReason?: string; modelStopReason?: string; limit?: 'time'; stoppedByCaller?: boolean;
  sessionFile?: string; sessionLeaf?: string;
  usage?: Usage; ownUsage?: Usage; toolUses?: number;
  isolated?: boolean; interrupted?: boolean;
}
export interface ProgramOwner {
  program: true; creator?: ProgramCreator; delegates: Set<Job>; lineage: Lineage; files: Job['files']; settled: boolean; completedAt?: number;
}
export type Owner = Job | ProgramOwner;
export interface Progress {
  activity: 'inference' | 'tool' | 'waiting' | 'compacting' | 'retrying' | 'settling';
  activityStartedAt: number; lastProgressAt: number; toolName?: string;
}
export interface Job extends RecordData {
  program?: false; owner?: Owner; lineage: Lineage; readonly anchor: string | null; profile: Profile;
  notice?: 'off' | 'sent';
  delivery?: ReturnType<typeof import('../shared/delivery.ts').delivery>;
  session?: AgentSession; model?: AgentModel; parentHistory?: HistoryAnchor;
  isolated: boolean; inheritContext: boolean;
  toolUses: number; turns: number; lastTool?: string; progress?: Progress;
  runTools?: number; runTokens?: number; contextPercent?: number;
  controller: AbortController; done: Promise<void>; settled: boolean; delegates: Set<Job>;
  // Only delegates still in flight at failure, never earlier private results.
  survivors?: Set<Job>;
  abandoned?: Promise<unknown>; files: ReturnType<typeof import('./history.ts').historyFiles>;
  invokedAt: number; invocation: number;
}
export type ChildOptions = {
  ctx: Context; job: Job; settings: Settings; cwd: string;
  resumeFile?: string; customTools: ToolDefinition[]; resetHistory: () => Promise<void>;
  parentPrompt?: string; rootEvents?: ExtensionAPI['events']; install?: (pi: ExtensionAPI) => void;
  parentTools?: Pick<ToolDefinition, 'name' | 'promptGuidelines'>[];
};
