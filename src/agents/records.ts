import { add } from '../shared/usage.ts';
import { existsSync } from 'node:fs';
import type { Usage } from '@earendil-works/pi-ai';
import { DEFAULT_MAX_BYTES, type ExtensionAPI } from '@earendil-works/pi-coding-agent';
import type { Context, Job, RecordData } from './types.ts';

export type Charge = { provider: string; model: string; note: string; usage: Usage };
const recordType = 'subagents:record';
export const noticeType = 'subagent-notification';
export const active = (r: RecordData) => r.status === 'queued' || r.status === 'running';
export const isLive = (r: RecordData): r is Job => 'done' in r;
export const errorText = (e: unknown) => e instanceof Error ? e.message : String(e);

// Model-visible data never includes the session file, extension details or provider internals.
export function summary(r: RecordData, result = true) {
  const { id, type, status, description, startedAt, handle, completedAt, limit, modelStopReason } = r;
  return {
    id, type, status, description, startedAt, handle, completedAt, limit, modelStopReason,
    stopReason: r.stopReason ?? (r.stoppedByCaller ? 'caller' : modelStopReason),
    partial: r.partial || ['error', 'stopped', 'aborted'].includes(status) || undefined,
    usage: r.usage, ownUsage: r.ownUsage, toolUses: r.toolUses,
    ...(isLive(r) ? {
      model: r.model && `${r.model.provider}/${r.model.id}`, thinking: r.thinking, inheritContext: r.inheritContext,
      maxMinutes: r.maxMinutes,
      alreadyRead: r.consumed || undefined, settling: !!r.abandoned || (!r.settled && !active(r)) || undefined,
    } : { saved: true }),
    ...(result && (!isLive(r) || r.settled) ? { result: r.result, error: r.error } : {}),
  };
}

// Never reopen a historical checkout or RPC-only grant in the parent's environment.
// Such records remain available for read-only results and history.
export function resumable(r: RecordData) {
  const old = r as RecordData & { worktreeLost?: boolean; cwd?: string; disallowedTools?: string[] };
  return !old.worktreeLost && !old.cwd && !old.disallowedTools?.length && !!(r.sessionFile || (isLive(r) && r.session));
}

export function snapshot(j: Job): RecordData {
  const { id, type, status, description, handle, startedAt, completedAt, limit, error, result, partial,
    stoppedByCaller, stopReason, modelStopReason, sessionFile, background } = j;
  return { id, type, status, description, handle, startedAt, completedAt, limit, error, result, partial,
    stoppedByCaller, stopReason, modelStopReason, sessionFile, background, isolated: j.isolated, toolUses: j.toolUses,
    usage: j.usage && add(undefined, j.usage), ownUsage: j.ownUsage && add(undefined, j.ownUsage),
    sessionLeaf: sessionFile ? j.session?.sessionManager.getLeafId() ?? j.sessionLeaf : undefined };
}

// A completion is evidence, not a new task. Inline complete small answers only.
// IDs remain readable even when a batch exceeds the inline budget.
export function completion(jobs: Job[]) {
  const budget = Math.min(1024, Math.floor(DEFAULT_MAX_BYTES / jobs.length));
  let content = jobs.map(({ id, type, handle, status, partial, result, error }) => {
    const base = { agent: handle ?? type, id, status, partial: partial || undefined };
    if ((result?.length ?? 0) + (error?.length ?? 0) <= budget) {
      const row = JSON.stringify({ ...base, result, error });
      if (Buffer.byteLength(row) < budget) return row;
    }
    if (error && error.length < budget) {
      const failure = JSON.stringify({ ...base, error, truncated: true });
      if (Buffer.byteLength(failure) < budget) return failure;
    }
    return JSON.stringify({ ...base, truncated: true });
  }).join('\n');
  if (Buffer.byteLength(content) > DEFAULT_MAX_BYTES) {
    content = JSON.stringify({ agents: jobs.map(j => j.id), truncated: true });
    if (Buffer.byteLength(content) > DEFAULT_MAX_BYTES)
      content = JSON.stringify({ finished: jobs.length, truncated: true, list: 'agent_result' });
  }
  const [first, ...others] = jobs.map(j => ({
    id: j.id, type: j.type, name: j.handle, description: j.description, status: j.status,
    resultPreview: (j.error || j.result)?.slice(0, 500),
    durationMs: j.completedAt! - j.startedAt,
    runTools: j.runTools, runTokens: j.runTokens,
  }));
  return { customType: noticeType, content, display: true, details: { ...first, others } };
}

// Only rebuild on branch navigation. A parked completion is not a grant to open a child file.
export class Records {
  saved = new Map<string, RecordData>();
  private anchors = new Set<string>();
  private handles = new Map<string, string>();
  private deferred = new Map<Job, RecordData>();
  departing?: { leaf: string | null; ctx: Context };
  private manager?: Context['sessionManager'];
  private charges = new Map<string, Charge[]>();
  private lost = new Set<string>();
  read = new WeakSet<RecordData>();
  constructor(private pi: ExtensionAPI) {}

  withSaved(live: Job[]): RecordData[] {
    // An earlier session_tree handler can prompt before restore. A veto
    // leaves the old leaf on the branch and emits no session_tree.
    if (this.departing) {
      const { leaf, ctx } = this.departing;
      if (!this.onBranch(leaf)) return [];
      // While Pi prepares a move it is neither idle nor streaming.
      if (ctx.isIdle() || ctx.signal) this.departing = undefined;
    }
    if (!this.saved.size) return live;
    const ids = new Set(live.map(j => j.id));
    const runs: RecordData[] = live.slice();
    for (const r of this.saved.values()) if (!ids.has(r.id)) runs.push(r);
    return runs;
  }
  named(handle: string) { return this.saved.get(this.handles.get(handle) ?? ''); }
  private index(r: RecordData) {
    const old = this.saved.get(r.id)?.handle?.toLowerCase();
    if (old && this.handles.get(old) === r.id) this.handles.delete(old);
    this.saved.set(r.id, r);
    if (r.handle) this.handles.set(r.handle.toLowerCase(), r.id);
  }
  restore(ctx: Context, live: Map<string, Job>, pending: Set<Job>) {
    this.saved.clear(); this.handles.clear(); this.anchors.clear(); this.lost.clear();
    this.departing = undefined;
    this.manager = ctx.sessionManager;
    const needed = new Set([...live.values(), ...pending, ...this.deferred.keys()].map(j => j.anchor));
    for (const id of this.charges.keys()) needed.add(id);
    for (const e of ctx.sessionManager.getBranch()) {
      if (needed.has(e.id)) this.anchors.add(e.id);
      if (e.type === 'custom' && e.customType === recordType) {
        const r = e.data as RecordData;
        if (typeof r?.id !== 'string' || typeof r.type !== 'string' || typeof r.status !== 'string' ||
            typeof r.description !== 'string' || typeof r.startedAt !== 'number') continue;
        const stopped = active(r) ? { ...r, status: 'stopped' as const, stopReason: 'session_end', interrupted: true } : r;
        this.index(stopped);
        this.lost.delete(r.id);
        if (r.background && !live.has(r.id) && stopped.stopReason === 'session_end') this.lost.add(r.id);
      } else if (e.type === 'custom_message' && e.customType === noticeType) {
        const d = e.details as { id: string; others?: {id: string}[]; lostWork?: boolean };
        if (d?.lostWork) for (const { id } of [d, ...(d.others ?? [])]) this.lost.delete(id);
      }
    }
    for (const [j, data] of this.deferred) if (this.here(j)) this.save(j, data);
    for (const [anchor, charges] of this.charges) if (this.anchors.has(anchor)) {
      this.charges.delete(anchor);
      this.report(anchor, charges);
    }
  }

  anchor(ctx: Context) {
    return this.track(ctx.sessionManager.getLeafId());
  }
  track(id: string | null) {
    if (id) this.anchors.add(id);
    return id;
  }
  here(j: Job) { return !j.anchor || this.anchors.has(j.anchor); }
  // Pi moves the leaf before awaiting session_tree handlers. An earlier handler
  // can yield before restore() updates the display cache. Check the live path on write.
  onBranch(anchor: string | null) {
    if (!anchor) return true;
    const manager = this.manager;
    if (!manager) return this.anchors.has(anchor);
    for (let id = manager.getLeafId(); id; id = manager.getEntry(id)?.parentId ?? null)
      if (id === anchor) return true;
    return false;
  }
  report(anchor: string | null, charges: Iterable<Charge>) {
    if (anchor && !this.onBranch(anchor)) {
      const parked = this.charges.get(anchor) ?? [];
      parked.push(...charges);
      this.charges.set(anchor, parked);
      return;
    }
    for (const charge of charges) this.pi.appendUsage({ kind: 'subagent', ...charge });
  }
  save(j: Job, data?: RecordData) {
    if (j.owner) return;
    data ??= snapshot(j);
    if (!this.onBranch(j.anchor)) { this.deferred.set(j, data); return; }
    this.deferred.delete(j);
    this.lost.delete(j.id);
    this.pi.appendEntry(recordType, data);
    this.index(data);
  }
  lostMessage() {
    if (!this.lost.size) return;
    const records = [...this.lost].map(id => this.saved.get(id)!);
    const content = records.map(r => JSON.stringify({
      agent: r.handle ?? r.type, id: r.id, status: r.status, stopReason: 'session_end',
      resumable: !!r.sessionFile && resumable(r) && existsSync(r.sessionFile),
    })).join('\n');
    const [first, ...others] = records.map(({ id, type, description, status }) => ({ id, type, description, status, lostWork: true }));
    this.lost.clear();
    return { message: { customType: noticeType, content, display: true, details: { ...first, others } } };
  }
}
