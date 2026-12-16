import { randomUUID } from 'node:crypto';
import { existsSync, statSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import type { Usage } from '@earendil-works/pi-ai';
import { captureHistory, historyFiles } from './history.ts';
import { profiles, settings, select, choose } from './profiles.ts';
import { add, errorText, isLive, Records, type Charge } from './records.ts';
import { AsyncLocalStorage } from 'node:async_hooks';
import { controls } from './controls.ts';
import type { checkout } from './worktree.ts';
import type { Args, Context, Job, Profile, RecordData } from './types.ts';

const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9_-]+/g, '-').slice(0, 64).replace(/^-+|-+$/g, '') || 'agent';
const root = (j: Job): Job => j.owner ? root(j.owner) : j;
const pool = (j: Job) => j.owner ? 'maxConcurrentNested' : j.background ? 'maxConcurrent' : 'maxConcurrentForeground';

// Nested sessions load other extensions, not another top-level manager.
export const child = new AsyncLocalStorage<boolean>();
// One loader per extension generation. No child runtime on sessions that never delegate.
let runtime: Promise<typeof import('./runner.ts')> | undefined;
const runner = () => runtime ??= import('./runner.ts');

export class Agents {
  ctx?: Context;
  cwd = process.cwd();
  settings = settings(this.cwd, false);
  registry = profiles(this.cwd, this.settings, false, this.settings.strictAgentFiles);
  jobs = new Map<string, Job>();
  records: Records;
  files = historyFiles();
  pending = new Set<Job>();
  private slots = { maxConcurrent: 0, maxConcurrentForeground: 0, maxConcurrentNested: 0 };
  private queue = new Map<Job, () => void>();
  private closing = false;
  private discovered = false;
  private released = new Set<string>();
  private cleanups = new Set<Promise<void>>();
  refresh = () => {};
  watch = (_job: Job) => {};
  notify = () => {};
  constructor(public pi: ExtensionAPI) { this.records = new Records(pi); }

  reload(ctx = this.ctx) {
    this.registry = profiles(this.cwd, this.settings, !!ctx?.isProjectTrusted(), this.settings.strictAgentFiles);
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
    const matches = (j: RecordData) => j.handle?.toLowerCase() === key || j.alias?.toLowerCase() === key;
    return this.records.saved.get(name) ?? this.list().find(matches) ?? this.records.named(key);
  }
  names(p: Profile, old?: RecordData, name?: string) {
    const taken = new Set(['main', 'parent']);
    for (const r of [...this.records.saved.values(), ...this.list()]) if (r.id !== old?.id && !this.released.has(r.id)) {
      if (r.handle) taken.add(r.handle);
      if (r.alias) taken.add(r.alias);
    }
    function reserve(base: string) {
      let value = base;
      for (let i = 2; taken.has(value); i++) value = `${base}-${i}`;
      taken.add(value);
      return value;
    }
    const handle = reserve(old?.handle ?? slug(p.name));
    const alias = old?.alias ?? (name?.trim() ? slug(name) : undefined);
    return { handle, alias: alias && alias !== handle ? reserve(alias) : undefined };
  }

  spawn(ctx: Context, a: Args, owner?: Job, cwd = ctx.cwd, external = false) {
    if (this.closing || owner?.controller.signal.aborted || owner?.settled) throw Error('Agent owner is no longer active.');
    if (cwd !== ctx.cwd && (!isAbsolute(cwd) || !statSync(cwd).isDirectory())) throw Error('Expected an absolute working directory.');
    const old = a.resume !== undefined ? this.find(a.resume, owner) : undefined;
    if (a.resume !== undefined && !old) throw Error(`Agent not found: ${a.resume}`);
    const live = old && isLive(old) ? old : undefined;
    if (live && (!live.settled || this.settling(live))) throw Error('Agent is still running or settling.');
    if (old && (old.worktreeLost || (!live?.session && !old.sessionFile))) throw Error('No resumable agent session.');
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
    const profile = select(this.registry, type, old || owner ? 'none' : opts.fallbackSubagent);
    if (old && profile.name !== old.type) throw Error(`Saved agent profile unavailable: ${old.type}`);
    const disallowedTools = old?.disallowedTools ?? a.disallowedTools;
    const p = disallowedTools?.length ? { ...profile, disallowedTools: [...(profile.disallowedTools ?? []), ...disallowedTools] } : profile;
    const depth = (owner?.depth ?? 0) + 1;
    if (owner && (depth > opts.maxSubagentDepth || !permitted || (permitted !== 'all' && !permitted.some(name => {
      try { return select(this.registry, name, 'none').name === p.name; } catch { return false; }
    }))))
      throw Error(`Nested agent not allowed: ${p.name}`);
    if (owner && opts.maxConcurrentNested && this.slots.maxConcurrentNested >= opts.maxConcurrentNested)
      throw Error(`Concurrent nested subagent limit reached (${opts.maxConcurrentNested}).`);
    if (live) {
      const capabilities = ({ tools, disallowedTools, extensions, excludeExtensions, skills, allowedSubagents, isolated, isolation, inheritContext }: Profile) =>
        JSON.stringify([tools, disallowedTools, extensions, excludeExtensions, skills, allowedSubagents, isolated, isolation, inheritContext]);
      if (capabilities(live.profile) !== capabilities(p)) throw Error('Agent permissions changed. Start a new agent.');
    }
    const model = !old ? choose(ctx, p, a.model, opts, undefined, this.ctx) : live?.session?.model;
    if (model && old && (p.model || opts.scopeModels)) choose(ctx, p, undefined, opts, model, this.ctx);
    const inheritContext = live?.inheritContext ?? (!old && (p.inheritContext ?? a.inherit_context ?? false));
    const isolated = old ? !!(old.isolated || p.isolated) : p.isolated ?? !!a.isolated;
    const background = external || ((old ? a.run_in_background : p.runInBackground ?? a.run_in_background) ?? (!owner && opts.backgroundByDefault));
    const tree = !old && opts.worktreeIsolation && (p.isolation ?? a.isolation) === 'worktree';
    if (old?.cwd) cwd = old.cwd;
    const done = Promise.withResolvers<void>(), started = Promise.withResolvers<void>();
    const j: Job = {
      id: old?.id ?? randomUUID().slice(0, 17), type: p.name, profile: p, owner, depth, disallowedTools, interrupted: old?.interrupted,
      ...(!owner && (live ? { handle: live.handle, alias: live.alias } : this.names(p, old, a.name))),
      status: 'queued', startedAt: Date.now(), description: a.description,
      anchor: owner ? owner.anchor : this.records.anchor(ctx), isolated, background, inheritContext,
      parentHistory: live?.parentHistory ?? (!old && inheritContext ? captureHistory(ctx.sessionManager) : undefined),
      model, thinking: live?.thinking ?? p.thinking ?? (!old ? a.thinking : undefined) ?? ctx.thinkingLevel ?? this.pi.getThinkingLevel(),
      maxMinutes: a.max_minutes, maxTurns: p.maxTurns ?? a.maxTurns ?? (opts.defaultMaxTurns || undefined),
      files: live?.files ?? historyFiles(), session: live?.session, sessionFile: old?.sessionFile, sessionLeaf: old?.sessionLeaf,
      turns: 0, runTools: 0, runTokens: 0, toolUses: live?.toolUses ?? 0,
      cwd: cwd !== ctx.cwd ? cwd : undefined, worktreeLost: tree || undefined,
      usage: old?.usage && add(undefined, old.usage), ownUsage: old?.ownUsage && add(undefined, old.ownUsage),
      controller: new AbortController(), done: done.promise, started: started.promise,
      settled: false, consumed: false, steering: [],
    };
    const key = pool(j);
    if (!owner) {
      if ((background && (!old || live)) || (opts[key] && this.slots[key] >= opts[key])) {
        this.records.save(j);
        j.anchor = this.records.anchor(ctx);
      }
      this.watch(j);
    }
    // A resumed ID now identifies the new invocation, not the unread old answer.
    if (live) this.pending.delete(live);
    this.jobs.set(j.id, j);
    const begin = () => {
      this.queue.delete(j);
      this.slots[key]++;
      void this.execute(j, ctx, a.prompt, cwd, tree, old, started.resolve).catch(error => {
        j.error = errorText(error); j.status = 'error'; j.settled = true;
      }).finally(() => {
        this.slots[key]--;
        done.resolve(); started.resolve();
        this.pump();
        this.refresh();
      });
    };
    this.queue.set(j, begin);
    this.emit('created', j);
    this.pump();
    this.refresh();
    return j;
  }
  private pump() {
    for (const [j, start] of this.queue) {
      const key = pool(j);
      if (!this.settings[key] || this.slots[key] < this.settings[key] || j.controller.signal.aborted) start();
    }
  }
  private async execute(j: Job, ctx: Context, text: string, cwd: string, tree: boolean, old: RecordData | undefined, started: () => void) {
    const { signal } = j.controller;
    const reopen = !!old && !j.session;
    // Lifetime totals include earlier invocations and children. Only charge this run's own usage.
    const charges = new Map<string, Charge>();
    let work: Awaited<ReturnType<typeof checkout>> | undefined;
    try {
      signal.throwIfAborted();
      j.status = 'running'; j.startedAt = Date.now();
      if (tree) work = await (await import('./worktree.ts')).checkout(this.pi, cwd, j.id);
      const { run } = await runner();
      signal.throwIfAborted();
      const customTools = [];
      if (!j.session && !j.isolated) {
        if (j.profile.allowedSubagents && j.depth < this.settings.maxSubagentDepth) customTools.push(...controls(this, j));
        if (j.parentHistory) customTools.push(j.files.parentTool(j.parentHistory));
      }
      await run({ job: j, ctx, config: this.ctx ?? ctx, cwd: work?.cwd ?? cwd, worktreeBase: work && cwd,
        resumeFile: reopen ? old?.sessionFile : undefined, settings: this.settings,
        parentTools: !j.session && j.profile.promptMode === 'append' ? (j.owner?.session ?? this.pi).getAllTools() : undefined,
        customTools: customTools.filter(t => !j.profile.disallowedTools?.includes(t.name)), resetHistory: j.files.reset,
      }, text, {
        child,
        ready: () => {
          if (reopen) this.consume(old);
          this.records.save(j); started(); this.emit('started', j); this.refresh();
        },
        children: () => j.profile.allowedSubagents ? this.list(j) : [],
        usage: (usage, provider, model) => {
          if (j.settled) return;
          this.usage(j, usage, provider, model);
          if (!this.settings.reportUsage || (!usage.totalTokens && !usage.cost.total)) return;
          const key = JSON.stringify([provider, model]);
          const charge = charges.get(key);
          if (charge) add(charge.usage, usage);
          else charges.set(key, { provider, model, note: j.type, usage: add(undefined, usage) });
        },
        compact: (reason, tokensBefore) => this.emit('compacted', j, { reason, tokensBefore }),
      });
    } catch (error) { if (!signal.aborted) j.error = errorText(error); }
    if (charges.size) this.records.report(j.anchor, charges.values());
    const children = j.profile.allowedSubagents ? this.list(j) : [];
    for (const k of children) if (!k.settled) this.stop(k);
    if (children.some(k => !k.settled || k.abandoned)) {
      const rest = Promise.all(children.map(async k => { await k.done; await k.abandoned; }));
      j.abandoned = Promise.all([j.abandoned, rest]);
    }
    if (work) {
      const { note } = await work.finish(j.description, !!j.abandoned || !!j.error || signal.aborted);
      j.result = (j.result ?? '') + note;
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
      if (old && this.records.saved.get(j.id)?.status === 'queued') this.records.save(j, old);
    } else this.records.save(j);
    if (j.background && !j.owner && !this.closing && !j.consumed && !j.stoppedByCaller) this.pending.add(j);
    this.emit(j.status === 'completed' || j.status === 'steered' ? 'completed' : 'failed', j);
    this.notify();
  }

  steer(j: Job | undefined, message: string) {
    if (!j || j.settled || j.controller.signal.aborted || !message.trim()) return false;
    if (!j.session || j.status === 'queued') j.steering.push(message);
    else void j.session.steer(message).catch(error => this.ctx?.ui.notify(errorText(error), 'warning'));
    this.emit('steered', j, { message });
    return true;
  }
  stop(j?: Job, reason = 'caller') {
    if (!j || j.settled || j.controller.signal.aborted) return false;
    j.stopReason = reason; j.stoppedByCaller = reason === 'caller'; j.status = 'stopped';
    j.controller.abort();
    for (const k of this.jobs.values()) if (k.owner?.id === j.id) this.stop(k, reason);
    this.pump();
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
  async mention(ctx: Context, handle: string, message: string) {
    const r = this.find(handle);
    if (r && isLive(r) && this.steer(r, message)) return;
    const p = this.reload().find(p => slug(p.name) === handle.toLowerCase());
    if (!r && !p) throw Error(`Unknown agent: ${handle}`);
    this.spawn(ctx, { description: message.slice(0, 80), prompt: message, resume: r?.id,
      subagent_type: p?.name ?? r!.type }, undefined, ctx.cwd, true);
  }
  private usage(job: Job, usage: Usage, provider: string, model: string) {
    job.ownUsage = add(job.ownUsage, usage);
    for (let r: Job | undefined = job; r; r = r.owner) r.usage = add(r.usage, usage);
    this.pi.events.emit('subagents:usage', { id: job.id, type: job.type, description: job.description, depth: job.depth,
      parentAgentId: job.owner?.id, provider, model, thinking: job.thinking, usage });
  }
  settling(j: Job) { return !!j.abandoned || (j.controller.signal.aborted && !j.settled); }
  info(r: RecordData) {
    const { id, type, status, description, sessionFile, startedAt, completedAt, result, error, stopReason } = r;
    const job = isLive(r) ? r : undefined, u = r.usage;
    return { id, type, status, description, sessionFile, startedAt, completedAt, result, error, stopReason,
      depth: job?.depth ?? 1, durationMs: (completedAt ?? Date.now()) - startedAt, toolUses: job?.toolUses ?? 0,
      parentAgentId: job?.owner?.id, isBackground: r.background, ownUsage: r.ownUsage, usage: u,
      tokens: u && { input: u.input, output: u.output, total: u.input + u.output + u.cacheWrite },
      ...(job && this.settling(job) && { settling: true }),
      ...(job && this.pending.has(job) && this.records.here(job) && { notificationPending: true }) };
  }
  private emit(name: string, j: Job, extra?: object) { this.pi.events.emit(`subagents:${name}`, { ...this.info(j), ...extra }); }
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
