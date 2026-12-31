import { add } from '../shared/usage.ts';
import { existsSync } from 'node:fs';
import type { Usage } from '@earendil-works/pi-ai';
import { type SessionEntry, type ExtensionAPI } from '@earendil-works/pi-coding-agent';
import type { Context, Job, RecordData, Settings } from './types.ts';
import { notify } from '../shared/notify.ts';

export type Charge = { provider: string; model: string; note: string; usage: Usage };
const recordType = 'subagents:record';
export const noticeType = 'subagent-notification';
export const active = (r: RecordData) => r.status === 'queued' || r.status === 'running';
export const isLive = (r: RecordData): r is Job => 'done' in r;
export const settling = (j: Job) => !!j.abandoned || (!j.settled && !active(j)) || !!(j.lineage?.cancelled && j.delegates.size);
export const away = (r: RecordData) => isLive(r) && !!r.lineage?.away;
export const errorText = (e: unknown) => e instanceof Error ? e.message : String(e);

// A finished branch retained only to settle charges grants no supervision.
// A failed intermediary can still have genuine work below it.
export function working(child: Job): boolean { return !child.lineage.done || waiting(child); }
export function waiting(job: Job): boolean {
  for (const child of job.delegates) if (working(child)) return true;
  return false;
}
export function runningChildren(job: Job) {
  if (job.status !== 'error') return;
  let count = 0;
  for (const child of job.delegates ?? []) if (working(child)) count++;
  return count || (job.survivors?.size ? 0 : undefined);
}

// Model-visible data never includes the session file, extension details or provider internals.
export function summary(r: RecordData, result = true) {
  const { id, type, status, description, startedAt, handle, completedAt, limit, modelStopReason } = r;
  return {
    id, type, status, description, startedAt, name: handle, completedAt, limit, modelStopReason,
    invocation: r.invocation, invokedAt: r.invokedAt, createdAt: r.createdAt, parentId: r.parentId,
    parentInvocation: r.parentInvocation, cwd: r.workDir, thinking: r.thinking, builtins: r.builtins?.slice(),
    model: isLive(r) && r.model ? `${r.model.provider}/${r.model.id}` : r.modelId,
    stopReason: r.stopReason ?? (r.stoppedByCaller ? 'caller' : modelStopReason),
    partial: r.partial || ['error', 'stopped', 'aborted'].includes(status) || undefined,
    usage: r.usage && add(undefined, r.usage), ownUsage: r.ownUsage && add(undefined, r.ownUsage), toolUses: r.toolUses,
    ...(isLive(r) ? { inheritContext: r.inheritContext,
      settling: settling(r) || undefined } : { saved: true }),
    ...(result && (!isLive(r) || r.settled) ? { result: r.result, earlierAnswers: r.earlierAnswers, error: r.error } : {}),
  };
}

export const savesSession = (profile: Job['profile'], owner: Job['owner'], settings: Pick<Settings, 'rememberAgents'>) =>
  profile.persistSession ?? (!owner && settings.rememberAgents);

export const resumable = (r: RecordData) => !!(r.sessionFile || (isLive(r) && r.session));

export function snapshot(j: Job): RecordData {
  const { id, type, status, description, handle, startedAt, completedAt, error, result, earlierAnswers, partial,
    stoppedByCaller, stopReason, modelStopReason, sessionFile } = j;
  return { id, type, status, description, handle, startedAt, completedAt, error, result, earlierAnswers, partial,
    invocation: j.invocation, invokedAt: j.invokedAt, createdAt: j.createdAt, notify: j.notify,
    parentId: j.parentId, parentInvocation: j.parentInvocation, workDir: j.workDir,
    modelId: j.model ? `${j.model.provider}/${j.model.id}` : j.modelId, thinking: j.thinking, builtins: j.builtins.slice(),
    stoppedByCaller, stopReason, modelStopReason, sessionFile, isolated: j.isolated, toolUses: j.toolUses,
    usage: j.usage && add(undefined, j.usage), ownUsage: j.ownUsage && add(undefined, j.ownUsage),
    sessionLeaf: sessionFile ? j.session?.sessionManager.getLeafId() ?? j.sessionLeaf : undefined };
}

export function preview(j: Job) {
  const { status: state, handle, type, partial, result, earlierAnswers, error } = j;
  const base = { state, stopReason: j.stopReason, name: (handle ?? type).slice(0, 100), partial,
    runningChildren: runningChildren(j), pendingMessages: j.lineage?.box?.size || undefined };
  const row = { ...base, result, earlierAnswers, error };
  const length = (result?.length ?? 0) + (error?.length ?? 0) + (earlierAnswers?.reduce((n, s) => n + s.length, 0) ?? 0);
  if (length <= 4096 && Buffer.byteLength(JSON.stringify(row)) <= 4096) return row;
  return { ...base, error: error?.slice(0, 200), truncated: true };
}

export class Records {
  saved = new Map<string, RecordData>();
  private deferred = new Map<Job, RecordData>();
  private charges = new Map<string, Charge[]>();
  private lost = new Set<string>();
  private recoverable = new Map<string, RecordData>();
  moving = () => false;
  constructor(private pi: ExtensionAPI, private disposed = () => false) {}

  *anchors() {
    for (const j of this.deferred.keys()) if (j.anchor) yield j.anchor;
    yield* this.charges.keys();
  }
  withSaved(live: Job[]): RecordData[] {
    if (this.moving()) return [];
    // Human menu only. An earlier result on this branch may share the ID of
    // a later off-branch invocation. Deferred results can outlive eviction.
    const runs: RecordData[] = live.filter(j => !away(j) || active(j));
    if (this.saved.size) {
      const ids = new Set(runs.filter(j => !away(j)).map(j => j.id));
      for (const r of this.saved.values()) if (!ids.has(r.id)) runs.push(r);
    }
    for (const j of this.deferred.keys()) if (away(j) && !active(j)) runs.push(j);
    return runs;
  }
  restore(ctx: Context, live: Map<string, Job>, entries: SessionEntry[], path?: Set<string>) {
    this.saved.clear(); this.lost.clear();
    const checkpoints = new Set<string>();
    if (path) for (const j of live.values()) j.lineage.away = !!j.anchor && !path.has(j.anchor);
    for (const e of entries) {
      if (e.type === 'custom' && e.customType === recordType) {
        const r = e.data as RecordData;
        if (typeof r?.id !== 'string' || typeof r.type !== 'string' || typeof r.status !== 'string' ||
            typeof r.description !== 'string' || (typeof r.startedAt !== 'number' && typeof r.invokedAt !== 'number')) continue;
        this.saved.set(r.id, r);
        this.lost.delete(r.id);
        if (active(r)) checkpoints.add(r.id); else checkpoints.delete(r.id);
        if (r.notify && !live.has(r.id) && (active(r) || r.stopReason === 'session_end')) this.lost.add(r.id);
      } else if (e.type === 'custom_message' && e.customType === noticeType) {
        const d = e.details as { id: string; others?: {id: string}[]; lostWork?: boolean };
        if (d?.lostWork) for (const { id } of [d, ...(d.others ?? [])]) this.lost.delete(id);
      }
    }
    // Recovery requires the file's last record for this agent to be on the
    // startup branch. /tree can revisit that record but never grant a new one.
    if (!path) this.recoverable.clear();
    const latest = new Map<string, RecordData>();
    if (!path && checkpoints.size) for (const e of ctx.sessionManager.getEntries()) {
      if (e.type !== 'custom' || e.customType !== recordType) continue;
      const r = e.data as RecordData;
      if (checkpoints.has(r?.id)) latest.set(r.id, r);
    }
    for (const id of checkpoints) {
      const r = this.saved.get(id)!;
      if (latest.get(id) !== r) this.lost.delete(id);
      // A queued resume still names the previous file, before validation.
      else if (r.status === 'running') this.recoverable.set(id, r);
      this.saved.set(id, { ...r, status: 'unknown', interrupted: this.recoverable.get(id) === r });
    }
    if (!path) return;
    for (const [j, data] of this.deferred) if (!j.anchor || path.has(j.anchor)) {
      j.lineage.away = false;
      try { this.save(j, data); }
      catch (error) { notify(ctx, 'Could not confirm that agent status was saved: ' + errorText(error)); }
    }
    for (const [anchor, charges] of this.charges) if (path.has(anchor)) {
      this.charges.delete(anchor);
      const warning = this.appendCharges(charges);
      if (warning) notify(ctx, warning);
    }
  }
  here(j: Job) { return !j.lineage.away; }
  report(j: Job, charges: Iterable<Charge>) {
    if (this.disposed()) return;
    if (j.anchor && (!this.here(j) || this.moving())) {
      const parked = this.charges.get(j.anchor) ?? [];
      parked.push(...charges);
      this.charges.set(j.anchor, parked);
      return;
    }
    return this.appendCharges(charges);
  }
  private appendCharges(charges: Iterable<Charge>) {
    // A write can succeed before throwing. Continue with the next charge, never replay the batch.
    let warning: string | undefined;
    for (const charge of charges) {
      try { this.pi.appendUsage({ kind: 'subagent', ...charge }); }
      catch (error) {
        const message = 'Could not confirm that agent usage was saved: ' + errorText(error);
        warning = warning ? warning + '; ' + message : message;
      }
    }
    return warning;
  }
  // Initial acceptance cannot be deferred like a later status update.
  checkpoint(j: Job, sm: Context['sessionManager']) {
    try {
      const before = sm.getLeafId(), data = snapshot(j);
      this.pi.appendEntry(recordType, data);
      if (this.disposed()) throw Error('Session closed during launch.');
      // Pi returns no ID. Subscribers may have appended more entries after ours.
      let e = sm.getLeafEntry();
      while (e?.parentId && e.id !== before && e.parentId !== before) e = sm.getEntry(e.parentId);
      if (e?.type !== 'custom' || e.parentId !== before || e.data !== data)
        throw Error('Launch record not on the active branch.');
      j.lineage.anchor = e.id;
      this.recoverable.delete(j.id);
      this.lost.delete(j.id);
      this.saved.set(j.id, data);
    } catch (error) {
      throw Error(`Agent not started. Could not confirm launch record: ${errorText(error)}`, { cause: error });
    }
  }
  save(j: Job, data?: RecordData) {
    if (this.disposed() || j.owner) return;
    data ??= snapshot(j);
    if (!this.here(j) || this.moving()) { this.deferred.set(j, data); return; }
    this.deferred.delete(j);
    this.lost.delete(j.id);
    this.pi.appendEntry(recordType, data);
    this.saved.set(data.id, data);
  }
  lostMessage() {
    if (!this.lost.size) return;
    const records = [...this.lost].map(id => this.saved.get(id)!);
    const content = records.map(r => JSON.stringify({
      agent: r.handle ?? r.type, id: r.id, state: r.status, stopReason: r.stopReason,
      truncated: r.result || r.earlierAnswers?.length ? true : undefined,
      resumable: r.status === 'unknown' ? undefined : !!r.sessionFile && existsSync(r.sessionFile),
    })).join('\n');
    const [first, ...others] = records.map(({ id, description, status }) => ({ id, description, unknown: status === 'unknown' || undefined }));
    this.lost.clear();
    return { message: { customType: noticeType, content, display: true, details: { lostWork: true, ...first, others } } };
  }
}
