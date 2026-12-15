import type { ExtensionToolContext } from '@earendil-works/pi-coding-agent';

export interface BackgroundItemSummary {
  readonly id: string;
  readonly kind: "job" | "watch";
  readonly state: string;
  readonly startedAt: number;
  readonly linkedJobId?: string;
  readonly endedAt?: number;
  readonly outcome?: string;
  readonly noticeState?: string;
}
export interface BackgroundStatusV1 {
  readonly version: 1;
  readonly rosterVisible?: true;
  readonly sessionId: string;
  readonly generation: string;
  readonly revision: number;
  readonly quiescence: "idle" | "busy" | "unknown";
  readonly counts: Readonly<{
    runningJobs: number;
    waitingWatches: number;
    readyNotices: number;
    inFlightSamples: number;
    pendingCleanup: number;
  }>;
  readonly items: readonly BackgroundItemSummary[];
}
export interface StatusRequest {
  sessionId: string;
  respond: (snapshot: BackgroundStatusV1) => void;
}

export type Activity = BackgroundItemSummary & { label?: string };

export type ReadPreview = {
  state: string;
  cursor?: number;
  reason?: string;
  output?: string;
  outputFile?: string;
  evidence?: string;
  evidenceFile?: string;
  truncated?: boolean;
};

export interface Artifact {
  id: string;
  file?: string;
  fileError?: string;
}

export interface JobOutput extends Artifact {
  bytes: number;
  tail: Buffer;
  incomplete: boolean;
}

type StopReason = "cancelled" | "timeout";
export type JobReason = StopReason | "exit" | "signal" | "start_error" | "cleanup_error";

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
  deadlineAt?: number;
  kind: "job";
  startedAt: number;
  label?: string;
  done: Promise<void>;
  readers?: Set<() => void>;
  newCursor?: number;
  link?: string;
  answered?: boolean;
}

export interface Watch extends Artifact {
  kind: "watch";
  startedAt: number;
  label?: string;
  state: "waiting" | "ready" | "submitted" | "cancelled";
  source: string;
  jobId?: string;
  jobFile?: string;
  durationMs?: number;
  endedAt?: number;
  deadlineAt?: number;
  deadline?: Timer;
  timer?: Timer;
  unanswered?: boolean;
  saving?: boolean;
  interval?: number;
  params?: {
    args: Record<string, unknown>;
    filter?: string;
    baseline?: string;
    ctrl: AbortController;
    toolCtx: ExtensionToolContext;
  };
  outcome?: JobReason | "match" | "tool_error" | "check_error";
  sequence: number;
  evidence?: string;
  truncated?: boolean;
  proposed?: boolean;
  deliveryError?: string;
}

export type Item = Job | Watch;
