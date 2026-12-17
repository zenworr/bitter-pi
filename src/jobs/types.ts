import type { ExtensionAPI, ModelRegistry } from '@earendil-works/pi-coding-agent';
import type { Lineage } from '../shared/children.ts';

export interface Caller {
  pi?: ExtensionAPI; line?: Lineage; generation: number;
  lists?: ReturnType<typeof import('../shared/snapshots.cjs').snapshots>;
  program?: { tools: string[]; pending: string[]; modelRegistry: ModelRegistry };
}

export interface Status {
  sessionId: string;
  busy: boolean;
  visibleCount: number;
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
  state: "starting" | "running" | "stopping" | "draining" | "finished";
  stop?: (why: StopReason) => boolean;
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
  deadlineAt?: number;
  startedAt: number;
  label?: string;
  done: Promise<void>;
  readers?: Set<() => void>;
  wake: 'off' | 'enabled' | 'pending' | 'sent';
  proposed?: boolean;
  deliveryError?: string;
}
