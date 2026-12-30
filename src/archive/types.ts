/** Absolute paths. Omitted sources are not searched. */
export type ArchiveSources = {
  /** Private writable directory per owner, outside the stores. Cached text persists after disposal. */
  cache: string;
  /** Pi sessions directory; set flat to skip subdirectories. */
  pi?: string;
  flat?: boolean;
  /** Claude Code projects directory. */
  claude?: string;
  /** Codex sessions directory. */
  codex?: string;
  /** OpenCode database file. */
  opencode?: string;
  /** Local exclusion rules. If configured, the file must exist and be valid. */
  exclude?: string;
  /** Reviewed JSONL import. Local exclusions do not filter it. */
  peer?: string;
};
export type Roots = ArchiveSources & { host: string; optionalExclude?: boolean };

// Fields consumed from the three JSONL formats. Tool payloads stay opaque.
export type Block = {
  type: string; id?: string; text?: string; name?: string; content?: unknown;
  namespace?: string; arguments?: unknown; argumentsError?: string; input?: unknown;
  is_error?: boolean; tool_use_id?: string;
};
export type Item = Block & {
  role?: string; parent_id?: string; parentId?: string; call_id?: string; tool_name?: string;
  content?: string | Item[];
  output?: unknown; tools?: unknown; status?: string; parameters?: unknown; action?: unknown;
  function?: { name?: string; arguments?: unknown };
};
export type Entry = {
  type: string; id?: string; parentId?: string | null; timestamp?: string; cwd?: string;
  parentSession?: string; name?: string; targetId?: string; display?: boolean; content?: unknown;
  uuid?: string; parentUuid?: string; sessionId?: string; agentId?: string; isSidechain?: boolean;
  tokensBefore?: number; details?: unknown; summary?: string;
  isMeta?: boolean; isCompactSummary?: boolean; isApiErrorMessage?: boolean;
  message?: {
    role: string; display?: boolean; content?: string | Block[]; model?: string; toolName?: string; toolCallId?: string;
    nestedCalls?: import('@earendil-works/pi-ai').NestedToolCalls;
    isError?: boolean; excludeFromContext?: boolean; command?: string; output?: string;
    exitCode?: number; cancelled?: boolean; truncated?: boolean;
    stopReason?: string; errorMessage?: string; fullOutputPath?: string; fullOutputError?: string;
  };
  payload?: Item & {
    cwd?: string; timestamp?: string; session_id?: string; thread_source?: string;
    source?: string | { subagent?: unknown };
  };
};
export type Part = {
  type: string; synthetic?: boolean; ignored?: boolean; text?: string; tool?: string; name?: string;
  callID?: string; call_id?: string; input?: unknown; output?: unknown;
  state?: { input?: unknown; raw?: unknown; error?: unknown; output?: unknown; status?: string };
};
export type Base = { id: string; timestamp: string | null; parentId?: string | null };
export type Row = Base & { role: string; text?: string; tool?: string; callId?: string; [field: string]: unknown };
export type Doc = { id: string; cwd?: string; title?: string | null; append?: boolean; rows: Iterable<Row> };

export type View = { path: string; count: number };
export type Source = 'pi' | 'claude' | 'codex' | 'opencode';
export type Input = {
  source: Source; path: string; version?: string; id?: string;
  cwd?: string; crc?: number; edited?: string[];
};
export type Saved = Input & { version: string; offset: number; size: number; count: number }
  & ({ crc: number; id: string } | { crc?: undefined });
export type Local = { host: string; policy?: string; inputs: Saved[]; count: number };
export type Combined = { local: string; peer: string; peerCount: number };
export type Meta = { stamp: string; version: number };
export type Snapshot = { fd: number; size: number; crc: number };
export type ExcludeRow = (source: string, id: string, title?: string | null) => boolean;
