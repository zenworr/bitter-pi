import type { ExtensionAPI, ModelRegistry } from '@earendil-works/pi-coding-agent';
import type { Lineage, ProgramCreator } from '../shared/children.ts';

export interface Caller {
  pi?: ExtensionAPI; line?: Lineage;
  lists?: ReturnType<typeof import('../shared/snapshots.cjs').snapshots>;
  program?: { tools: string[]; pending: string[]; modelRegistry: ModelRegistry; creator?: ProgramCreator };
}

export interface Status {
  sessionId: string;
  busy: boolean;
  running: boolean;
  visibleCount: number;
}

export interface JobStart {
  sessionId: string;
  id: string;
  kind: 'bash' | 'javascript';
  parentId: string;
  parentInvocation?: number;
}

export interface JobEnd extends JobStart {
  reason: JobReason;
  exitCode: number | null;
  signal: NodeJS.Signals | null;
}

export interface StatusRequest {
  sessionId: string;
  respond: (snapshot: Status) => void;
}

export interface JobOutput {
  id: string;
  file?: string;
  fileError?: string;
  bytes: number;
  tail: Buffer;
  incomplete: boolean;
}

type StopReason = "cancelled" | "timeout";
export type JobReason = StopReason | "script_error" | "completed" | "exit" | "signal" | "start_error" | "cleanup_error";

export interface JobProcess extends JobOutput {
  write?: (text: string | null, signal?: AbortSignal) => Promise<void>;
  state: "starting" | "running" | "stopping" | "draining" | "finished";
  stop?: (why: StopReason) => boolean;
  startedAt?: number;
  endedAt?: number;
  exitCode?: number | null;
  signal?: NodeJS.Signals | null;
  reason?: JobReason;
  error?: string;
}

export type Timer = { t?: NodeJS.Timeout; cancelled: boolean };
export interface OutputStream {
  write(chunk: Buffer): boolean;
  onDrain(resume: () => void): void;
  close(): Promise<void>;
}

export interface Job extends JobProcess {
  line: Lineage;
  stopReason?: 'user';
  deadlineAt?: number;
  label?: string;
  kind: 'bash' | 'javascript';
  cwd: string; createdAt: number;
  wake: 'off' | 'enabled' | 'pending' | 'sent';
}
