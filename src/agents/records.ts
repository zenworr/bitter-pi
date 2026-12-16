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

export function add(total: Usage | undefined, delta: Usage) {
  if (!total) return { ...delta, cost: { ...delta.cost } };
  for (const k of ['input', 'output', 'cacheRead', 'cacheWrite'] as const) {
    total[k] += delta[k];
    total.cost[k] += delta.cost[k];
  }
  for (const k of ['reasoning', 'imageOutput', 'cacheWrite1h'] as const) {
    if (delta[k] != null) total[k] = (total[k] ?? 0) + delta[k];
  }
  if (total.cost.totalFromProvider && !delta.cost.totalFromProvider) total.cost.totalFromProvider = false;
  total.totalTokens += delta.totalTokens;
  total.cost.total += delta.cost.total;
  return total;
}

// Model-visible data never includes the session file, extension details or provider internals.
export function summary(r: RecordData, result = true) {
  const { id, type, status, description, startedAt, handle, alias, completedAt, limit, modelStopReason } = r;
  return {
    id, type, status, description, startedAt, handle, alias, completedAt, limit, modelStopReason,
    stopReason: r.stopReason ?? (r.stoppedByCaller ? 'caller' : modelStopReason),
    partial: r.partial || ['error', 'stopped', 'aborted'].includes(status) || undefined,
    usage: r.usage, ownUsage: r.ownUsage,
    ...(isLive(r) ? {
      model: r.model && `${r.model.provider}/${r.model.id}`, thinking: r.thinking, inheritContext: r.inheritContext,
      maxMinutes: r.maxMinutes, maxTurns: r.maxTurns, toolUses: r.toolUses,
      alreadyRead: r.consumed || undefined, settling: !!r.abandoned || (!r.settled && !active(r)) || undefined,
    } : { saved: true, outputFile: r.outputFile }),
    ...(result && (!isLive(r) || r.settled) ? { result: r.result, error: r.error } : {}),
  };
}

export function snapshot(j: Job): RecordData {
  const { id, type, status, description, handle, alias, startedAt, completedAt, limit, error, result, partial,
    stoppedByCaller, stopReason, modelStopReason, sessionFile, worktreeLost, background } = j;
  return { id, type, status, description, handle, alias, startedAt, completedAt, limit, error, result, partial,
    stoppedByCaller, stopReason, modelStopReason, sessionFile, worktreeLost, background, isolated: j.isolated,
    usage: j.usage && add(undefined, j.usage), ownUsage: j.ownUsage && add(undefined, j.ownUsage),
    disallowedTools: j.disallowedTools, cwd: j.cwd, sessionLeaf: sessionFile ? j.session?.sessionManager.getLeafId() ?? j.sessionLeaf : undefined };
}

// A completion is evidence, not a new task. Inline complete small answers only.
// IDs remain readable even when a batch exceeds the inline budget.
export function completion(jobs: Job[]) {
  const budget = Math.min(1024, Math.floor(DEFAULT_MAX_BYTES / jobs.length));
  let content = jobs.map(({ id, type, handle, alias, status, partial, result, error }) => {
    const base = { agent: alias ?? handle ?? type, id, status, partial: partial || undefined };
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
      content = JSON.stringify({ finished: jobs.length, truncated: true, list: 'get_subagent_result' });
  }
  const [first, ...others] = jobs.map(j => ({
    id: j.id, type: j.type, name: j.alias ?? j.handle, description: j.description, status: j.status,
    resultPreview: (j.error || j.result)?.slice(0, 500), toolUses: j.toolUses, turnCount: j.turns,
    durationMs: j.completedAt! - j.startedAt, totalTokens: j.usage?.totalTokens ?? 0,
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
  private manager?: Context['sessionManager'];
  private charges = new Map<string, Charge[]>();
  private lost = new Set<string>();
  read = new WeakSet<RecordData>();
  constructor(private pi: ExtensionAPI) {}

  named(handle: string) { return this.saved.get(this.handles.get(handle) ?? ''); }
  private index(r: RecordData) {
    const old = this.saved.get(r.id);
    for (const key of [old?.alias, old?.handle]) if (key && this.handles.get(key.toLowerCase()) === r.id)
      this.handles.delete(key.toLowerCase());
    this.saved.set(r.id, r);
    for (const key of [r.handle, r.alias]) if (key) this.handles.set(key.toLowerCase(), r.id);
  }
  restore(ctx: Context, live: Map<string, Job>, pending: Set<Job>) {
    this.saved.clear(); this.handles.clear(); this.anchors.clear(); this.lost.clear();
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
    const id = ctx.sessionManager.getLeafId();
    if (id) this.anchors.add(id);
    return id;
  }
  here(j: Job) { return !j.anchor || this.anchors.has(j.anchor); }
  // Pi moves the leaf before awaiting session_tree handlers. An earlier handler
  // can yield before restore() updates the display cache. Check the live path on write.
  private onBranch(anchor: string | null) {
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
  save(j: Job, data = snapshot(j)) {
    if (j.owner) return;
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
      agent: r.alias ?? r.handle ?? r.type, id: r.id, status: r.status, stopReason: 'session_end',
      resumable: !!r.sessionFile && !r.worktreeLost && existsSync(r.sessionFile),
      outputFile: r.outputFile && existsSync(r.outputFile) ? r.outputFile : undefined,
    })).join('\n');
    const [first, ...others] = records.map(({ id, type, description, status }) => ({ id, type, description, status, lostWork: true }));
    this.lost.clear();
    return { message: { customType: noticeType, content, display: true, details: { ...first, others } } };
  }
}
