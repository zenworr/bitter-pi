import { existsSync } from 'node:fs';
import type { Usage } from '@earendil-works/pi-ai';
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import type { Context, Job, RecordData } from './types.ts';

const recordType = 'subagents:record';
export const noticeType = 'subagent-notification';
export const active = (r: RecordData) => r.status === 'queued' || r.status === 'running';
export const isLive = (r: RecordData): r is Job => 'done' in r;
export const errorText = (e: unknown) => e instanceof Error ? e.message : String(e);
export const escape = (text: string) => text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');

export function add(total: Usage | undefined, delta: Usage) {
  if (!total) return { ...delta, cost: { ...delta.cost } };
  for (const k of ['input', 'output', 'cacheRead', 'cacheWrite'] as const) {
    total[k] += delta[k];
    total.cost[k] += delta.cost[k];
  }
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
    ...(isLive(r) ? {
      model: r.model && `${r.model.provider}/${r.model.id}`, thinking: r.thinking, inheritContext: r.inheritContext,
      maxMinutes: r.maxMinutes, maxTurns: r.maxTurns, toolUses: r.toolUses, usage: r.usage,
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
    disallowedTools: j.disallowedTools, cwd: j.cwd, sessionLeaf: sessionFile ? j.session?.sessionManager.getLeafId() ?? j.sessionLeaf : undefined };
}

export function notice(r: RecordData, note?: string) {
  const title = note ? `Background agent "${r.description}" didn't finish before the previous session ended` : r.description;
  const result = [r.error, r.result].filter(Boolean).join('\n');
  const preview = result.length > 500 ? result.slice(0, 500) + '… [truncated]' : result;
  return ['<task-notification>', `<task-id>${escape(r.id)}</task-id>`,
    isLive(r) && r.toolCallId && `<tool-use-id>${escape(r.toolCallId)}</tool-use-id>`,
    note && r.outputFile && existsSync(r.outputFile) && `<output-file>${escape(r.outputFile)}</output-file>`,
    `<status>${r.status === 'completed' ? 'Done' : r.status[0].toUpperCase() + r.status.slice(1)}</status>`,
    `<summary>${escape(title)}</summary>`, note && `<note>${escape(note)}</note>`,
    preview && `<result>${escape(preview)}</result>`, '</task-notification>'].filter(Boolean).join('\n');
}

// Only rebuild on branch navigation. A parked completion is not a grant to open a child file.
export class Records {
  saved = new Map<string, RecordData>();
  private anchors = new Set<string>();
  private handles = new Map<string, string>();
  private deferred = new Map<Job, RecordData>();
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
    const needed = new Set([...live.values(), ...pending, ...this.deferred.keys()].map(j => j.anchor));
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
  }

  anchor(ctx: Context) {
    const id = ctx.sessionManager.getLeafId();
    if (id) this.anchors.add(id);
    return id;
  }
  here(j: Job) { return !j.anchor || this.anchors.has(j.anchor); }
  save(j: Job, data = snapshot(j)) {
    if (j.owner) return;
    if (!this.here(j)) { this.deferred.set(j, data); return; }
    this.deferred.delete(j);
    this.lost.delete(j.id);
    this.pi.appendEntry(recordType, data);
    this.index(data);
  }
  lostMessage() {
    if (!this.lost.size) return;
    const records = [...this.lost].map(id => this.saved.get(id)!);
    const content = records.map(r => notice(r, !r.sessionFile ? 'cannot be resumed: conversation was not saved'
      : r.worktreeLost || !existsSync(r.sessionFile) ? 'cannot be resumed: session or worktree gone' : 'resumable')).join('\n\n');
    const [first, ...others] = records.map(({ id, type, description, status }) => ({ id, type, description, status, lostWork: true }));
    this.lost.clear();
    return { message: { customType: noticeType, content, display: true, details: { ...first, others } } };
  }
}
