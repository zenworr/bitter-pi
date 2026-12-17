import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { captureHistory, historyFiles } from './history.ts';
import { profiles, settings, select, choose } from './profiles.ts';
import { add, errorText, isLive, Records, resumable, type Charge } from './records.ts';
import { AsyncLocalStorage } from 'node:async_hooks';
import { controls } from './controls.ts';
import type { Args, Context, Job, Profile, RecordData } from './types.ts';

const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9_-]+/g, '-').slice(0, 64).replace(/^-+|-+$/g, '') || 'agent';
const root = (j: Job): Job => j.owner ? root(j.owner) : j;

// Nested sessions load other extensions, not another top-level manager.
export const child = new AsyncLocalStorage<boolean>();
// One loader per extension generation. No child runtime on sessions that never delegate.
let runtime: Promise<typeof import('./runner.ts')> | undefined;
const runner = () => runtime ??= import('./runner.ts');

export class Agents {
  ctx?: Context;
  cwd = process.cwd();
  settings = settings(this.cwd, false);
  registry = profiles(this.cwd, false);
  jobs = new Map<string, Job>();
  records: Records;
  files = historyFiles();
  pending = new Set<Job>();
  private slots = 0;
  private queue = new Map<Job, () => void>();
  private closing = false;
  private discovered = false;
  private released = new Set<string>();
  private cleanups = new Set<Promise<void>>();
  refresh = () => {};
  watch = () => {};
  notify = () => {};
  constructor(public pi: ExtensionAPI) { this.records = new Records(pi); }

  reload(ctx = this.ctx) {
    this.registry = profiles(this.cwd, !!ctx?.isProjectTrusted());
    return [...this.registry.values()];
  }
  restore(ctx: Context) {
    this.ctx = ctx;
    this.records.restore(ctx, this.jobs, this.pending);
    this.refresh();
  }
  list(owner?: Job): Job[] {
    return [...this.jobs.values()].filter(j => j.owner?.id === owner?.id && (owner || this.records.here(j)));
  }
  find(name: string, owner?: Job): RecordData | undefined {
    const exact = this.jobs.get(name);
    if (exact && exact.owner?.id === owner?.id && (owner || this.records.here(exact))) return exact;
    if (owner) return;
    const key = name.replace(/^@/, '').toLowerCase();
    return this.records.saved.get(name) ?? this.list().find(j => j.handle?.toLowerCase() === key) ?? this.records.named(key);
  }
  private handle(name: string, old?: RecordData) {
    const base = old?.handle ?? slug(name);
    const used = new Set<string>();
    for (const r of [...this.records.saved.values(), ...this.list()]) {
      used.add(r.id);
      if (r.handle && r.id !== old?.id && !this.released.has(r.id)) used.add(r.handle.toLowerCase());
    }
    let handle = base;
    for (let i = 2; used.has(handle); i++) handle = `${base}-${i}`;
    return handle;
  }

  spawn(ctx: Context, a: Args, owner?: Job, fromMenu = false) {
    if (this.closing || owner?.controller.signal.aborted || owner?.settled) throw Error('Agent owner is no longer active.');
    const old = a.resume !== undefined ? this.find(a.resume, owner) : undefined;
    if (a.resume !== undefined && !old) throw Error(`Agent not found: ${a.resume}`);
    const live = old && isLive(old) ? old : undefined;
    if (live && (!live.settled || live.abandoned)) throw Error('Agent is still running or settling.');
    if (old && !resumable(old)) throw Error('No resumable agent session.');
    if (old && this.jobs.has(old.id) && !live) throw Error('Agent is active on another branch.');
    const opts = this.settings;
    if (!this.discovered) {
      this.reload();
      this.discovered = true;
      queueMicrotask(() => { this.discovered = false; });
    }
    const permitted = owner?.profile.allowedSubagents;
    const type = old?.type ?? a.subagent_type;
    if (!type?.trim()) throw Error('A new agent requires subagent_type.');
    const p = select(this.registry, type);
    if (old && p.name !== old.type) throw Error(`Saved agent profile unavailable: ${old.type}`);
    const depth = (owner?.depth ?? 0) + 1;
    if (owner && (depth > opts.maxSubagentDepth || !permitted || (permitted !== 'all' && !permitted.some(name => {
      try { return select(this.registry, name).name === p.name; } catch { return false; }
    }))))
      throw Error(`Nested agent not allowed: ${p.name}`);
    // A queued child can deadlock every slot behind its waiting parents.
    if (owner && this.slots >= opts.maxConcurrent) throw Error(`Concurrent subagent limit reached (${opts.maxConcurrent}).`);
    if (live) {
      const capabilities = ({ tools, disallowedTools, extensions, skills, allowedSubagents, isolated, inheritContext }: Profile) =>
        JSON.stringify([tools, disallowedTools, extensions, skills, allowedSubagents, isolated, inheritContext]);
      if (capabilities(live.profile) !== capabilities(p)) throw Error('Agent permissions changed. Start a new agent.');
    }
    const model = old ? live?.session?.model : choose(ctx, p, a.model);
    if (model && old && p.model) choose(ctx, p, undefined, model);
    const inheritContext = live?.inheritContext ?? (!old && (p.inheritContext ?? a.inherit_context ?? false));
    const isolated = old ? !!(old.isolated || p.isolated) : p.isolated ?? !!a.isolated;
    const background = fromMenu || ((old ? a.run_in_background : p.runInBackground ?? a.run_in_background) ?? (!owner && opts.backgroundByDefault));
    const done = Promise.withResolvers<void>(), started = Promise.withResolvers<void>();
    const j: Job = {
      id: old?.id ?? randomUUID().slice(0, 17), type: p.name, profile: p, owner, depth, interrupted: old?.interrupted,
      handle: owner ? undefined : live?.handle ?? this.handle(a.name?.trim() || p.name, old),
      status: 'queued', startedAt: Date.now(), description: a.description,
      anchor: owner ? owner.anchor : this.records.anchor(ctx), isolated, background, inheritContext,
      parentHistory: live?.parentHistory ?? (!old && inheritContext ? captureHistory(ctx.sessionManager) : undefined),
      model, thinking: live?.thinking ?? p.thinking ?? (!old ? a.thinking : undefined) ?? ctx.thinkingLevel ?? this.pi.getThinkingLevel(),
      maxMinutes: a.max_minutes,
      files: live?.files ?? historyFiles(), session: live?.session, sessionFile: old?.sessionFile, sessionLeaf: old?.sessionLeaf,
      turns: 0, runTools: 0, runTokens: 0, toolUses: live?.toolUses ?? 0,
      usage: old?.usage && add(undefined, old.usage), ownUsage: old?.ownUsage && add(undefined, old.ownUsage),
      controller: new AbortController(), done: done.promise, started: started.promise,
      settled: false, consumed: false, steering: [],
    };
    // Capture append policy at launch: a queued child may start after the parent run ends.
    let parentPrompt: string | undefined;
    if (!j.session && p.promptMode === 'append') {
      parentPrompt = ctx.getSystemPrompt();
      if (fromMenu && ctx.isIdle() && 'getSystemPromptOptions' in ctx && typeof ctx.getSystemPromptOptions === 'function') {
        const base = ctx.getSystemPromptOptions();
        if (base.customPrompt === undefined && base.forceSystemPrompt === undefined) {
          this.pi.events.emit('bitter-pi:system:policy', (policy: string) => {
            parentPrompt = parentPrompt?.replace(/^You are a coding assistant running inside pi,[^]*?\n<\/docs>/, () => policy);
          });
        }
      }
    }
    const queued = this.slots >= opts.maxConcurrent;
    if (!owner) {
      if (queued || (background && (!old || live))) {
        this.records.save(j);
        j.anchor = this.records.anchor(ctx);
      }
      this.watch();
    }
    // A resumed ID now identifies the new invocation, not the unread old answer.
    if (live) this.pending.delete(live);
    this.jobs.set(j.id, j);
    const begin = () => {
      this.queue.delete(j);
      this.slots++;
      void this.execute(j, ctx, a.prompt, old, queued, started.resolve, parentPrompt).catch(error => {
        j.error = errorText(error); j.status = 'error'; j.settled = true;
      }).finally(() => {
        this.slots--;
        done.resolve(); started.resolve();
        if (this.slots < this.settings.maxConcurrent) this.queue.values().next().value?.();
        this.refresh();
      });
    };
    if (queued) this.queue.set(j, begin);
    else begin();
    this.refresh();
    return j;
  }
  private async execute(j: Job, ctx: Context, text: string, old: RecordData | undefined, queued: boolean, started: () => void, parentPrompt?: string) {
    const { signal } = j.controller;
    const reopen = !!old && !j.session;
    // Lifetime totals include earlier invocations and children. Only charge this run's own usage.
    const charges = new Map<string, Charge>();
    try {
      signal.throwIfAborted();
      j.status = 'running'; j.startedAt = Date.now();
      const { run } = await runner();
      signal.throwIfAborted();
      const customTools = [];
      if (!j.session && !j.isolated) {
        if (j.profile.allowedSubagents && j.depth < this.settings.maxSubagentDepth) customTools.push(...controls(this, j));
        if (j.parentHistory) customTools.push(j.files.parentTool(j.parentHistory));
      }
      await run({ job: j, ctx, cwd: ctx.cwd, parentPrompt,
        resumeFile: reopen ? old?.sessionFile : undefined, settings: this.settings,
        parentTools: !j.session && j.profile.promptMode === 'append' ? (j.owner?.session ?? this.pi).getAllTools() : undefined,
        customTools: customTools.filter(t => !j.profile.disallowedTools?.includes(t.name)), resetHistory: j.files.reset,
      }, text, {
        child,
        ready: () => {
          if (reopen) this.consume(old);
          this.records.save(j); started(); this.refresh();
        },
        children: () => j.profile.allowedSubagents ? this.list(j) : [],
        usage: (usage, provider, model) => {
          if (j.settled) return;
          j.ownUsage = add(j.ownUsage, usage);
          for (let r: Job | undefined = j; r; r = r.owner) r.usage = add(r.usage, usage);
          if (!this.settings.reportUsage || (!usage.totalTokens && !usage.cost.total)) return;
          const key = JSON.stringify([provider, model]);
          const charge = charges.get(key);
          if (charge) add(charge.usage, usage);
          else charges.set(key, { provider, model, note: j.type, usage: add(undefined, usage) });
        },
      });
    } catch (error) { if (!signal.aborted) j.error = errorText(error); }
    if (charges.size) this.records.report(j.anchor, charges.values());
    const children = j.profile.allowedSubagents ? this.list(j) : [];
    for (const k of children) if (!k.settled) this.stop(k);
    if (children.some(k => !k.settled || k.abandoned)) {
      const rest = Promise.all(children.map(async k => { await k.done; await k.abandoned; }));
      j.abandoned = Promise.all([j.abandoned, rest]);
    }
    j.completedAt = Date.now();
    j.status = signal.aborted ? j.limit && !j.stoppedByCaller ? 'aborted' : 'stopped'
      : j.error ? 'error' : j.limit ? 'steered' : 'completed';
    if (signal.aborted) { j.partial = true; j.stopReason ??= j.limit ?? 'caller'; }
    j.settled = true;
    // A tool that ignored cancellation can append its result after the bounded stop returned.
    if (j.abandoned) {
      const leaf = j.session?.sessionManager.getLeafId();
      j.abandoned = j.abandoned.then(() => {
        if (this.jobs.get(j.id) === j && j.sessionFile && leaf !== j.session?.sessionManager.getLeafId()) this.records.save(j);
      }).catch(e => this.ctx?.ui.notify(errorText(e), 'warning')).finally(() => { j.abandoned = undefined; });
    }
    if (reopen && !j.session) {
      this.jobs.delete(j.id); // preserve the original conversation, including its result
      if (old?.sessionFile && !existsSync(old.sessionFile)) this.released.add(j.id);
      // The queued checkpoint may be on a different branch than the active index.
      if (queued && old) this.records.save(j, old);
    } else this.records.save(j);
    if (j.background && !j.owner && !this.closing && !j.consumed && !j.stoppedByCaller) this.pending.add(j);
    this.notify();
  }

  steer(j: Job | undefined, message: string) {
    if (!j || j.settled || j.controller.signal.aborted || !message.trim()) return false;
    if (!j.session || j.status === 'queued') j.steering.push(message);
    else void j.session.steer(message).catch(error => this.ctx?.ui.notify(errorText(error), 'warning'));
    return true;
  }
  stop(j?: Job, reason = 'caller') {
    if (!j || j.settled || j.controller.signal.aborted) return false;
    j.stopReason = reason; j.stoppedByCaller = reason === 'caller'; j.status = 'stopped';
    j.controller.abort();
    for (const k of this.jobs.values()) if (k.owner?.id === j.id) this.stop(k, reason);
    this.queue.get(j)?.(); // Settle a cancelled waiter without waiting for the active run.
    return true;
  }
  consume(j: RecordData) {
    if (!isLive(j)) {
      this.records.read.add(j);
      // A completion can outlive its live session while parked on another branch.
      for (const prior of this.pending) {
        if (prior.id === j.id && prior.startedAt === j.startedAt && this.records.here(prior)) this.pending.delete(prior);
      }
      return true;
    }
    if (!j.settled) return false;
    j.consumed = true;
    this.pending.delete(j);
    const saved = this.records.saved.get(j.id);
    if (saved && saved.startedAt === j.startedAt) this.records.read.add(saved);
    return true;
  }
  detach() {
    const jobs = this.list().filter(j => j.detached && !j.settled);
    for (const j of jobs) j.detached?.();
    return jobs.length > 0;
  }
  busy() {
    for (const j of this.jobs.values()) if (!j.settled || j.abandoned) return true;
    return false;
  }
  running() { return [...this.jobs.values()].filter(j => !j.settled); }
  async waitForAll() {
    while (this.running().length) await Promise.all(this.running().map(j => j.done));
  }
  evict(all = false) {
    const cutoff = Date.now() - 600000;
    for (const j of this.jobs.values()) {
      const top = this.jobs.get(root(j).id) ?? root(j);
      if (!all && (!j.settled || j.abandoned || !top.settled || (top.completedAt ?? 0) > cutoff)) continue;
      this.jobs.delete(j.id);
      if (!j.session) continue;
      const task = runner().then(r => r.shutdown(j.session)).finally(() => this.cleanups.delete(task));
      this.cleanups.add(task);
    }
  }
  async close() {
    this.closing = true;
    for (const j of this.running()) this.stop(j, 'session_end');
    await this.waitForAll();
    this.evict(true);
    await Promise.all([...this.cleanups, this.files.reset()]);
    this.pending.clear();
  }
}
