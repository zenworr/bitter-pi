import { randomUUID } from 'node:crypto';
import { parseArgs, type ExtensionAPI, type ExtensionToolContext } from '@earendil-works/pi-coding-agent';
import { captureHistory, historyFiles } from './history.ts';
import { profiles, settings, select, choose, permitted, UnlistedModel } from './profiles.ts';
import { add } from '../shared/usage.ts';
import { capturedBuiltins, executionSettings, terminalSelection } from '../shared/execution.ts';
import type { ExecutionInputs, AgentSettings } from '../shared/inputs.ts';
import { errorText, isLive, preview, Records, resumable, runningChildren, savesSession, summary, waiting, working, type Charge } from './records.ts';
import { launchTurns, type Lineage, type ProgramCreator } from '../shared/children.ts';
import { agentHistory, current, launch } from './controls.ts';
import { attach, cancelTree, discard, finish, Inbox, resumeInbox } from '../shared/mail.ts';
import { delivery } from '../shared/delivery.ts';
import type { Processes } from '../shared/processes.ts';
import type { Target } from '../shared/wait.ts';
import type { AgentModel, Args, Context, Job, Owner, Profile, ProgramOwner, RecordData } from './types.ts';
import { notify } from '../shared/notify.ts';

function root(j: Owner) {
  while (!j.program && j.owner) j = j.owner;
  return j;
}
// A failed run can still own the only cancellation path to a background job.
function retained(j: Job) {
  const { box, children } = j.lineage;
  return j.delegates.size || box?.queued.size || box?.corrections?.length || (box?.parked && children?.size);
}

// One loader per extension generation. No child runtime on sessions that never delegate.
let runtime: Promise<typeof import('./runner.ts')> | undefined;
const runner = () => runtime ??= import('./runner.ts');

// A queued warm resume already has a session, but no run to consume steering.
export const steeringSession = (j: Job) => j.status === 'running' && j.session?.isStreaming ? j.session : undefined;

// A wave of tool replies can otherwise run every child's next request in
// one microtask drain. Only overflow waits, never an ordinary continuation.
const replyWidth = 128;
function replyTurns(width: number) {
  const pending = new Set<() => void>();
  let used = 0;
  function drain() {
    used = 0;
    for (const resume of pending) {
      resume();
      if (++used === width) break;
    }
    if (used) setImmediate(drain);
  }
  return (stop: AbortSignal, run?: AbortSignal) => {
    if (used < width) {
      if (used++ === 0) setImmediate(drain);
      return;
    }
    const signal = run ? AbortSignal.any([stop, run]) : stop;
    return new Promise<void>(resolve => {
      function resume() { pending.delete(resume); signal.removeEventListener('abort', resume); resolve(); }
      pending.add(resume);
      signal.addEventListener('abort', resume);
    });
  };
}

export class Agents {
  ctx?: Context;
  hub!: Processes;
  private active = new Set<Job>();
  cwd = process.cwd();
  settings: AgentSettings;
  registry: ReadonlyMap<string, Profile>;
  jobs = new Map<string, Job>();
  records: Records;
  files = historyFiles();
  pending = new Set<Job>();
  private slots = 0;
  private settling = 0;
  private publishingEnd = false;
  private launchTurn = launchTurns();
  private longBranch = false;
  private replyTurn?: ReturnType<typeof replyTurns>;
  private queue = new Map<Job, () => void>();
  unmount = () => {};
  private discovered = false;
  private cleanups = new Set<Promise<void>>();
  refresh = () => {};
  watch = () => {};
  constructor(public pi: ExtensionAPI, private inputs?: ExecutionInputs) {
    this.settings = inputs?.settings ?? settings(this.cwd, false);
    this.registry = inputs?.profiles ?? profiles(this.cwd, false);
    this.records = new Records(pi, () => this.hub?.disposed);
  }

  reload(ctx = this.ctx) {
    if (!this.inputs) this.registry = profiles(this.cwd, !!ctx?.isProjectTrusted());
    return [...this.registry.values()];
  }
  *anchors() {
    for (const j of this.jobs.values()) if (j.anchor) yield j.anchor;
    yield* this.records.anchors();
  }
  restore(ctx: Context, entries = ctx.sessionManager.getBranch(), path?: Set<string>) {
    this.ctx = ctx;
    // Yield to input every few starts unless Pi’s footer has to scan a long
    // branch on each paint. Reuse the branch already read for restoration.
    this.longBranch = entries.length >= 32_000;
    this.records.restore(ctx, this.jobs, entries, path);
    this.refresh();
    if (path) {
      this.admit();
      return this.files.reset();
    }
  }
  // A preceding session_tree handler can free slots after Pi moved the leaf
  // but before we know which queued acceptances survived.
  private admit() {
    if (this.hub.closed || !this.queue.size || this.hub.moved()) return;
    while (this.queue.size && this.slots < this.settings.maxConcurrent) this.queue.values().next().value!();
  }
  // Only live peers, never saved runs or agents hidden by a branch change.
  counts(self: Lineage) {
    let agents = 0, queued = 0;
    for (const j of this.active) {
      if (j.lineage === self || !this.records.here(j)) continue;
      if (j.status === 'running') agents++;
      if (j.status === 'queued') queued++;
    }
    return { agents, queued };
  }
  private get maxDepth() {
    const { maxSubagentDepth } = this.settings;
    return maxSubagentDepth === null ? null : Math.max(1, maxSubagentDepth);
  }
  private belowDepthLimit(depth: number) {
    const limit = this.maxDepth;
    return limit === null || depth < limit;
  }
  capacity({ depth }: Lineage) {
    const { maxConcurrent: slotLimit } = this.settings;
    // Cancelling a queued invocation briefly runs its cleanup through begin().
    return { freeSlots: Math.max(0, slotLimit - this.slots), slotLimit, depth, maxDepth: this.maxDepth };
  }
  program(lineage: Lineage, creator: ProgramCreator) {
    const owner: ProgramOwner = { program: true, creator, delegates: new Set(), lineage, files: historyFiles(), settled: false };
    const allowed = lineage.allowedSubagents?.length && !lineage.excludeTools?.includes('agent_run') &&
      this.belowDepthLimit(lineage.depth);
    const close = async () => {
      owner.settled = true;
      owner.completedAt = Date.now();
      const children = [...owner.delegates];
      owner.delegates.clear();
      for (const j of children) this.stop(j, 'owner_end');
      // Program delegates have no controller or resumable grant after exit.
      await Promise.all([owner.files.reset(), ...children.map(j => j.done.then(() => this.shutdown(j)))]);
      // Parents finishing before a background child track its cleanup in `abandoned`.
      // Let that chain unwind without waiting indefinitely on an uncooperative tool.
      for (const j of children) if (this.jobs.get(j.id) === j) this.jobs.delete(j.id);
      if (children.some(j => j.abandoned)) {
        await new Promise<void>(resolve => setImmediate(resolve));
        if (children.some(j => j.abandoned)) throw Error('Agents started by this program are still cleaning up after cancellation.');
      }
    };
    let cleanup: Promise<void> | undefined;
    return { tools: allowed ? [launch(this, owner)] : [],
      bind: (pi: ExtensionAPI) => { if (allowed) pi.on('session_start', (_, ctx) => agentHistory(pi, ctx, this, owner)); },
      close: () => cleanup ??= close() };
  }
  private record(id: string) {
    const j = this.jobs.get(id);
    return j && this.records.here(j) ? j : this.records.saved.get(id);
  }
  private authority(j: Job | undefined, who: Lineage) {
    // A failed lead can neither supervise nor cancel live work. Its own
    // supervisor may collect and stop those runs, but cannot take them over.
    let supervisor = j;
    while (supervisor?.owner && !supervisor.owner.program && supervisor.owner.survivors?.has(supervisor))
      supervisor = supervisor.owner;
    const owner = supervisor?.owner;
    // Agents keep their IDs across resumes. Programs own work only for their lifetime.
    const controlled = owner ? (owner.program ? owner.lineage === who : owner.id === who.id) : who === this.hub.root;
    if (controlled) return supervisor === j ? 'owner' : 'supervisor';
    // Do not disclose a private result or an agent on another branch in a refusal.
    if (j && (!j.settled || (j.lineage.box?.parked && who.parent === j.lineage))) return 'peer';
  }
  owned(id: string, who: Lineage) {
    const r = this.record(id);
    if (!r) return;
    const role = this.authority(isLive(r) ? r : undefined, who);
    if (role === 'owner') return r;
    if (role) throw Error((role === 'supervisor' ? 'Temporary supervisors can collect results and stop work. ' : '') +
      'Only the owner can read this agent’s transcript or resume it.');
  }
  private view(r: RecordData, who: Lineage): Target | undefined {
    const j = isLive(r) ? r : undefined;
    const line = j?.lineage ?? (r.notify ? who.box?.notice(r.id, r.invocation) : undefined);
    const role = this.authority(j, who);
    if (!role) return;
    const controlled = role !== 'peer', inherited = role === 'supervisor';
    return { controlled, line, inherited, view() {
      const { id, description, status: state, createdAt, invokedAt, invocation, parentId, parentInvocation, startedAt, completedAt, thinking } = r;
      const model = j?.model ? `${j.model.provider}/${j.model.id}` : r.modelId;
      const peer = { id, name: r.handle ?? r.type, kind: 'agent', parentId, parentInvocation, description: description.slice(0, 512),
        createdAt, invokedAt, invocation, startedAt, completedAt, state, model, thinking,
        accepts: line?.box && !line.box.closed && !line.cancelled ? 'message' : false };
      if (!controlled) return peer;
      const { status, ...data } = summary(r);
      return { ...peer, ...data, ...(state === 'running' && j?.progress), name: peer.name,
        controlled: inherited || undefined, pendingMessages: line?.box?.size,
        runningChildren: j && runningChildren(j),
        notice: line?.notice ? 'pending' : j && !j.settled && r.notify ? 'enabled' : j?.notice };
    } };
  }
  target(id: string, who: Lineage) {
    const r = this.record(id);
    if (r) return this.view(r, who);
  }
  *rows(who: Lineage) {
    for (const j of this.active) if (this.records.here(j)) {
      const t = this.view(j, who);
      if (t && !t.controlled) yield t.view(false);
    }
    const owned = who === this.hub.root ? this.records.saved.keys() : who.agentIds;
    for (const id of owned ?? []) {
      const t = this.target(id, who);
      if (!t?.controlled) continue;
      yield t.view(false);
      const job = this.jobs.get(id);
      if (job?.survivors && this.records.here(job)) yield* this.survivingRows(job, who);
    }
  }
  private *survivingRows(job: Job, who: Lineage): Generator<object> {
    for (const child of job.survivors!) if (this.records.here(child)) {
      const t = this.view(child, who);
      if (t?.controlled) yield t.view(false);
      if (child.survivors) yield* this.survivingRows(child, who);
    }
  }

  private lifecycle(phase: 'start' | 'end', j: Job, parent: Lineage) {
    if (this.hub.disposed) return; // Direct SDK disposal invalidates Pi before cleanup.
    this.pi.events.emit(`bitter-pi:agents:${phase}`, {
      sessionId: this.hub.root.id, id: j.id, invocation: j.invocation, state: j.status,
      parentId: parent.id, parentInvocation: parent.invocation,
    });
  }
  private hasWork() { return !!(this.active.size || this.settling); }
  private released(notice = false) {
    if (this.hub.closed || this.publishingEnd) return;
    this.watch();
    // Execution can stop long before a parked notice is delivered. Signal
    // both the end of execution and the final notice drain, not every receipt.
    if (!this.hasWork() && (!notice || !this.pending.size))
      this.pi.events.emit('bitter-pi:agents:idle', { sessionId: this.hub.root.id });
  }

  admitting = false;
  launch(caller: Context, a: Args, owner?: Owner, signal?: AbortSignal, fromMenu = false) {
    try { return this.spawn(caller, a, owner, fromMenu); }
    catch (error) {
      if (!(error instanceof UnlistedModel)) throw error;
      // Nothing has been accepted yet. Revalidate ownership, capacity and
      // profile together after the await, outside the admission lock.
      return runner().then(async r => {
        const checked = await r.recheck(error, signal, this.inputs?.modelRuntime);
        signal?.throwIfAborted();
        return this.spawn(caller, a, owner, fromMenu, checked);
      });
    }
  }
  spawn(caller: Context | ExtensionToolContext, a: Args, owner?: Owner, fromMenu = false, checked?: AgentModel) {
    const parent = this.hub.check(owner?.lineage ?? this.hub.root);
    let j: Job;
    this.admitting = true;
    try { j = this.accept(parent, caller, a, owner, fromMenu, checked); }
    finally { this.admitting = false; }
    this.lifecycle('start', j, parent);
    this.refresh();
    return j;
  }
  private accept(parent: Lineage, caller: Context | ExtensionToolContext, a: Args, owner: Owner | undefined, fromMenu: boolean, checked?: AgentModel) {
    if (owner?.settled || (!owner?.program && owner?.controller.signal.aborted))
      throw Error('Agent owner is no longer active.');
    // A program carries the creator's selected model, but its scripted prompt,
    // transcript and SDK session must never become the agent's parent context.
    const ctx = owner?.program ? this.ctx : caller;
    const creator = owner?.program ? owner.creator : undefined;
    if (!ctx) throw Error('Agent owner is no longer active.');
    const old = a.resume !== undefined ? this.owned(a.resume, parent) : undefined;
    if (a.resume !== undefined && !old) throw Error(`Agent not found: ${a.resume}`);
    const live = old && isLive(old) ? old : undefined;
    // A final record can notify listeners before mail is parked and
    // supervision is published. Only a finished lineage is safe to replace.
    if (live && (!live.lineage.done || live.abandoned || (live.lineage.cancelled && live.delegates.size))) throw Error('This agent is still running or cleaning up. Wait for it to finish before resuming it.');
    if (old && !resumable(old)) throw Error('This agent has no saved conversation to resume. Start a new agent.');
    const other = old && !live && this.jobs.get(old.id);
    if (other && (!other.lineage.done || other.abandoned || retained(other))) throw Error('Agent is still active on another branch of this Pi session.');
    const opts = this.settings;
    if (!this.inputs && !this.discovered) {
      this.reload();
      this.discovered = true;
      queueMicrotask(() => { this.discovered = false; });
    }
    const type = old?.type ?? a.subagent_type;
    if (!type?.trim()) throw Error('A new agent requires subagent_type.');
    const p = select(this.registry, type);
    if (old && p.name !== old.type) throw Error(`Saved agent profile unavailable: ${old.type}`);
    const depth = (parent?.depth ?? 0) + 1;
    if (owner && (!this.belowDepthLimit(parent.depth) || !permitted(this.registry, parent.allowedSubagents)(p)))
      throw Error(`Nested agent not allowed: ${p.name}`);
    // A queued child can deadlock every slot behind its waiting parents.
    if (live && this.slots >= opts.maxConcurrent && waiting(live))
      throw Error('No free slot to resume this agent. Its children are still running under your control. No resume queued.');
    if (depth > 1 && this.slots >= opts.maxConcurrent) throw Error(`0 of ${opts.maxConcurrent} shared slots free. Nested launches do not queue. No agent started.`);
    if (live?.session) {
      if (live.session.sessionFile && !savesSession(p, owner, opts))
        throw Error('Transcript saving is now off. Existing files remain, and Pi may still save answers in the main session. '
          + (owner ? 'Start a new agent. Nested agents cannot resume after a reload.'
            : 'Start a new agent or run /reload in Pi before resuming. Reloading stops running agents and jobs.'));
      const capabilities = ({ tools, disallowedTools, extensions, skills, allowedSubagents, isolated, inheritContext }: Profile) =>
        JSON.stringify([tools, disallowedTools, extensions, skills, allowedSubagents, isolated, inheritContext]);
      if (capabilities(live.profile) !== capabilities(p)) throw Error('Agent permissions changed. Start a new agent.');
    }
    // A program's private registry need not contain the creator's providers.
    // Inherit its launch selection only when no model needs resolving.
    const selection = p.model === undefined && a.model === undefined ? caller : ctx;
    // A cold resume restores omitted choices from the child transcript, not the
    // parent's possibly stale record. Validate explicit requests before accepting.
    const restore = old && a.model === undefined;
    const model = restore ? live?.session?.model : choose(selection, p, a.model, undefined, checked);
    if (restore && model && p.model) choose(ctx, p, undefined, model, checked);
    const thinking = p.thinking ?? a.thinking ?? (old ? live?.session?.thinkingLevel
      : creator?.thinking ?? ctx.thinkingLevel ?? this.pi.getThinkingLevel());
    // Snapshot the actual caller, not the root, before queueing. Programs have
    // their own launch snapshot, and a menu has no ExtensionToolContext.
    const parentSession = owner && !owner.program ? owner.session : undefined;
    const active = creator ? ['codemode', ...creator.builtins] : parentSession?.getActiveToolNames() ?? this.pi.getActiveTools();
    const cli = this.inputs ? { excludeTools: [...this.inputs.excludeTools] } : parseArgs(process.argv.slice(2));
    const defaults = this.inputs ? undefined : this.pi.getSettings().defaultTools;
    const { selected, deny, noTools } = terminalSelection(cli, defaults, p.disallowedTools);
    const requested = p.tools ?? creator?.builtins ?? capturedBuiltins(active, 'tools' in caller ? caller.tools :
      this.pi.getAllTools().filter(t => t.exposure === 'codemode' || t.exposure === 'deferred'));
    const builtins = live?.session ? live.builtins : [...new Set(requested)].filter(name => selected(name, !!noTools));
    const inheritContext = live?.inheritContext ?? (!owner?.program && !old && selected('history') && (p.inheritContext ?? a.inherit_context ?? false));
    const isolated = old ? !!(old.isolated || p.isolated) : p.isolated ?? !!a.isolated;
    const done = Promise.withResolvers<void>();
    const id = old?.id ?? randomUUID().slice(0, 17);
    const invocation = old ? (old.invocation ?? 1) + 1 : 1;
    const invokedAt = Date.now();
    const j: Job = {
      id, type: p.name, profile: p, owner, interrupted: old?.interrupted,
      builtins, previousBuiltins: old?.builtins, excludeTools: [...deny],
      activeTools: active.filter(name => name === 'codemode' || builtins.includes(name)),
      parentId: old ? old.parentId : parent.id, parentInvocation: old ? old.parentInvocation : parent.invocation, invocation, invokedAt,
      createdAt: old ? old.createdAt : invokedAt, workDir: ctx.cwd, modelId: old?.modelId,
      handle: a.name?.trim() || old?.handle || p.name, notice: 'off',
      status: 'queued', description: a.description, notify: a.notify ?? true,
      lineage: { id, invocation, parent, depth, allowedSubagents: p.allowedSubagents, excludeTools: p.disallowedTools,
        anchor: parent.anchor },
      get anchor() { return this.lineage.anchor; }, isolated, inheritContext,
      parentHistory: live?.parentHistory ?? (!old && inheritContext ? captureHistory(ctx.sessionManager) : undefined),
      model, thinking,
      files: live?.files ?? historyFiles(), delivery: live?.delivery, session: live?.session, sessionFile: old?.sessionFile, sessionLeaf: old?.sessionLeaf,
      turns: 0, runTools: 0, runTokens: 0, toolUses: old?.toolUses ?? 0,
      usage: old?.usage && add(undefined, old.usage), ownUsage: old?.ownUsage && add(undefined, old.ownUsage),
      controller: new AbortController(), done: done.promise, settled: false, delegates: new Set(),
    };
    // Capture append policy at launch: a queued child may start after the parent run ends.
    let parentPrompt: string | undefined;
    if (!j.session && p.promptMode === 'append') {
      parentPrompt = creator?.prompt ?? ctx.getSystemPrompt();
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
    if (!owner) this.records.checkpoint(j, ctx.sessionManager);
    this.attach(j, live);
    if (other) this.shutdown(other);
    this.jobs.set(j.id, j);
    this.active.add(j);
    const begin = () => {
      this.queue.delete(j);
      if (j.lineage.away) this.stop(j, 'session_end');
      this.slots++;
      void this.execute(j, ctx, a.prompt, old, parentPrompt).catch(error => {
        j.error = j.error ? j.error + '; ' + errorText(error) : errorText(error);
        j.status = 'error'; j.settled = true;
      }).finally(() => {
        this.slots--;
        // Child sessions may outlive this invocation, not the owning session.
        if (j.status === 'error' && !this.hub.closed && !j.lineage.cancelled) {
          // An empty snapshot still transfers accounting links on warm resume.
          if (j.delegates.size) j.survivors = new Set([...j.delegates].filter(working));
          const box = j.lineage.box;
          if (box && !box.closed) {
            if (resumable(j)) box.park();
            else box.reject(j.lineage, 'unavailable');
          }
        }
        if (!j.abandoned) this.detach(j);
        // A waiting caller can consume the notice inside finish(). Keep this
        // invocation active until then so idle cannot overtake its end.
        if (j.notify && !this.hub.closed && j.lineage.cancelled !== 'caller') {
          // A running agent already keeps the session busy. Mail awaiting its
          // explicit resume must not keep an otherwise idle session busy.
          if (!j.owner || j.owner.program) this.pending.add(j);
          finish(j.lineage, preview(j), sent => {
            j.notice = sent ? 'sent' : 'off';
            if (this.pending.delete(j)) this.released(true);
          });
        } else finish(j.lineage);
        this.active.delete(j);
        // A failed parent can be retaining this child only for late usage.
        for (let p = j.lineage.parent; p?.invocation; p = p.parent) {
          if (!p.done) { p.box?.changed?.(); break; }
        }
        this.hub.root.box?.changed?.();
        done.resolve();
        // An end listener can synchronously collect the last pending notice.
        this.publishingEnd = true;
        try { this.lifecycle('end', j, parent); }
        finally { this.publishingEnd = false; }
        this.released();
        this.admit();
        this.refresh();
      });
    };
    if (queued) this.queue.set(j, begin);
    else begin();
    return j;
  }
  // Only after the launch checkpoint succeeds: attach this invocation and
  // transfer the conversation's live links, never its original launch receipt.
  private attach(j: Job, live?: Job) {
    const { owner, lineage } = j;
    if (owner) {
      (owner.lineage.agentIds ??= new Set()).add(j.id);
      if (!owner.program) {
        if (live) owner.delegates.delete(live);
        owner.delegates.add(j);
      }
      // A program also owns the parked conversations of its nested agents.
      const top = root(owner);
      if (top.program) {
        if (live) top.delegates.delete(live);
        top.delegates.add(j);
      }
    }
    attach(lineage, () => { this.stop(j, lineage.cancelled); });
    lineage.agentIds = live?.lineage.agentIds;
    // Mail can survive without workers. Conversely, stopping a failed lead
    // discards mail but leaves its workers' results under supervision.
    if (live?.lineage.box?.parked) resumeInbox(live.lineage, lineage);
    else if (!j.isolated) lineage.box = new Inbox();
    if (live?.survivors) {
      live.survivors = undefined;
      j.delegates = live.delegates;
      for (const child of j.delegates) child.owner = j;
      for (const check of this.hub.moves) check();
    }
  }
  // A failed delegate stays linked while any of its children are active.
  // Wake the first running ancestor when the last one finishes, even if it
  // requested no notice. A resumed owner receives all subsequent charges.
  private detach(j: Job) {
    while (j.owner && !j.owner.program && !j.delegates.size) {
      const owner: Job = j.owner;
      owner.delegates.delete(j);
      if (!owner.survivors) break;
      if (!owner.owner && !owner.delegates.size && this.jobs.get(owner.id) === owner) {
        try { this.records.save(owner); }
        catch (error) { notify(this.ctx, 'Could not confirm that final agent usage was saved: ' + errorText(error)); }
      }
      j = owner;
    }
  }
  private async execute(j: Job, ctx: Context, text: string, old: RecordData | undefined, parentPrompt?: string) {
    const { signal } = j.controller;
    const reopen = !!old && !j.session;
    // Lifetime totals include earlier invocations and children. Only charge this run's own usage.
    const charges = new Map<string, Charge>();
    try {
      signal.throwIfAborted();
      j.status = 'running'; j.startedAt = Date.now();
      await (ctx.mode !== 'tui' ? this.launchTurn()
        : this.longBranch ? this.launchTurn(8, 128) : this.launchTurn(2, 4));
      signal.throwIfAborted();
      const { run } = await runner();
      signal.throwIfAborted();
      const owner = () => current(this, j) as Job;
      const line = () => owner().lineage;
      const delegate = !!j.profile.allowedSubagents?.length && this.belowDepthLimit(j.lineage.depth);
      const customTools = j.isolated ? [] : this.hub.tools(line, j.files);
      const tool = !j.isolated && delegate && !j.profile.disallowedTools?.includes('agent_run') && launch(this, j);
      if (tool) customTools.push(tool);
      const parent = j.owner?.program ? this.pi : j.owner?.session ?? this.pi;
      await run({ job: j, ctx, cwd: ctx.cwd, parentPrompt, rootEvents: this.pi.events, inputs: this.inputs,
        piSettings: this.inputs && !j.session ? executionSettings(this.pi.getSettings()) : undefined,
        resumeFile: reopen ? old?.sessionFile : undefined, persist: savesSession(j.profile, j.owner, this.settings),
        install: pi => {
          // A warm session keeps this hook and its tools, not its invocation or slot count.
          let announced = 0;
          if (tool) pi.on('before_agent_start', event => {
            if (event.messageType !== 'user' || !event.systemPromptOptions.selectedTools.includes('agent_run')) return;
            const job = owner();
            if (announced === job.invocation || job.session?.getToolDefinition('agent_run')?.parameters !== tool.parameters) return;
            announced = job.invocation;
            const { depth, maxDepth, freeSlots, slotLimit } = this.capacity(job.lineage);
            return { message: { customType: 'bitter-pi:capacity', display: false,
              content: `[Pi] Depth ${depth}${maxDepth === null ? '' : ` of ${maxDepth}`}. At invocation ${job.invocation} start, ${freeSlots} of ${slotLimit} shared slots were free. Nested launches do not queue.` } };
          });
          j.delivery = delivery(pi, () => line().box);
          if (j.profile.extensions !== false) this.hub.jobs?.install(pi, line);
          pi.on('session_start', (_, ctx) => {
            if (delegate || j.parentHistory) agentHistory(pi, ctx, this, j);
            if (j.profile.extensions === false) return;
            const off = this.hub.provideWork(pi, ctx, line);
            pi.on('session_shutdown', () => off?.());
          });
        },
        parentTools: !j.session && j.profile.promptMode === 'append'
          ? (j.owner?.program ? j.owner.creator.tools : parent.getAllTools()) : undefined,
        customTools: customTools.filter(t => !j.profile.disallowedTools?.includes(t.name)), resetHistory: j.files.reset,
      }, text, {
        reply: this.ctx?.mode === 'tui' && this.settings.maxConcurrent > replyWidth
          ? this.replyTurn ??= replyTurns(replyWidth) : undefined,
        ready: () => { if (j.sessionFile) this.records.save(j); this.refresh(); },
        usage: (usage, provider, model) => {
          j.ownUsage = add(j.ownUsage, usage);
          for (let r: Owner | undefined = j; r && !r.program; r = r.owner) r.usage = add(r.usage, usage);
          if (!this.settings.reportUsage || (!usage.totalTokens && !usage.cost.total)) return;
          const key = JSON.stringify([provider, model]);
          const charge = charges.get(key);
          if (charge) add(charge.usage, usage);
          else charges.set(key, { provider, model, note: j.type, usage: add(undefined, usage) });
        },
      });
    } catch (error) { if (!signal.aborted) j.error = errorText(error); }
    const report = () => {
      if (!charges.size) return;
      const warning = this.records.report(j, charges.values());
      if (warning) notify(this.ctx, warning);
      charges.clear();
    };
    report();
    // Errors end the request, not the team's authorization. An explicit
    // stop (including shutdown) has already cancelled the whole subtree.
    const children = j.error && !signal.aborted ? [] : [...j.delegates];
    if (children.some(k => !k.settled || k.abandoned)) {
      const rest = Promise.all(children.map(async k => { await k.done; await k.abandoned; }));
      j.abandoned = Promise.all([j.abandoned, rest]);
    }
    if (old && signal.aborted) {
      // A stop during queueing or startup can precede the requested switch.
      j.model = j.session?.model;
      j.thinking = j.session?.thinkingLevel ?? old.thinking;
    }
    j.completedAt = Date.now();
    j.status = signal.aborted ? 'stopped' : j.error ? 'error' : 'completed';
    if (signal.aborted) { j.partial = true; j.stopReason ??= 'caller'; }
    j.settled = true;
    // The next warm invocation can append before an open viewer paints again.
    j.sessionLeaf = j.session?.sessionManager.getLeafId() ?? j.sessionLeaf;
    // A tool that ignored cancellation can append its result after the bounded stop returned.
    if (j.abandoned) {
      this.settling++;
      j.abandoned = j.abandoned.then(() => {
        report();
        this.detach(j);
        const leaf = j.sessionLeaf;
        j.sessionLeaf = j.session?.sessionManager.getLeafId() ?? leaf;
        // Descendants and failed setup can report costs without moving this session’s leaf.
        if (this.jobs.get(j.id) === j && (children.length || leaf !== j.sessionLeaf || !j.session))
          this.records.save(j);
      }).catch(e => notify(this.ctx, errorText(e))).finally(() => { this.settling--; j.abandoned = undefined; this.released(); });
    }
    this.records.save(j);
  }
  steer(j: Job | undefined, message: string) {
    if (!j || j.settled || j.controller.signal.aborted || !message.trim()) return false;
    if (j.isolated) {
      const session = steeringSession(j);
      if (!session) return false;
      // Isolated sessions have no input hooks or skills. Queue literal input before cancellation can intervene.
      session.agent.steer({ role: 'user', content: [{ type: 'text', text: message }], timestamp: Date.now() });
    } else if (j.lineage.box && !j.lineage.box.closed) j.lineage.box.correct(message, this.hub.root.box);
    else return false;
    return true;
  }
  stop(j?: Job, reason = 'caller') {
    if (!j || j.controller.signal.aborted) return false;
    const explicit = reason === 'caller' || reason === 'user' || reason === 'supervisor';
    if (j.settled && !(explicit && j.lineage.box?.parked)) return false;
    if (explicit && !j.lineage.cancelled) { cancelTree(j.lineage, reason); return true; }
    j.stopReason = reason; j.stoppedByCaller = reason === 'caller'; j.status = 'stopped';
    j.controller.abort();
    if (!explicit) for (const k of j.delegates) this.stop(k, reason);
    this.queue.get(j)?.();
    return true;
  }
  expectsNotice() {
    for (const j of this.active) {
      if (!j.owner && j.notify && !j.settled && j.lineage.cancelled !== 'caller' && !j.lineage.away) return true;
    }
    return false;
  }
  status() {
    const running = this.hasWork();
    const box = this.hub?.root.box;
    return { running, busy: !!(running || this.hub?.closed || this.pending.size || box?.first()) };
  }
  running() { return [...this.active]; }
  private headless() {
    for (const j of this.active) if (!root(j).program) return true;
    return false;
  }
  async drain(signal?: AbortSignal) {
    const box = this.hub.root.box!;
    while (!signal?.aborted && !this.hub.closed && !box.first() && this.headless()) {
      const next = Promise.withResolvers<void>();
      // Pi waits for agent_end before shutdown can stop the children.
      const wake = () => next.resolve();
      box.changed = wake;
      signal?.addEventListener('abort', wake);
      await next.promise;
      signal?.removeEventListener('abort', wake);
      box.changed = undefined;
    }
  }
  private shutdown(j: Job) {
    if (j.lineage.box?.parked) {
      j.lineage.box.reject(j.lineage, 'unavailable');
      discard(j.lineage);
    }
    // A closing program and the root can both join the last invocation.
    if (!j.session || j.shutdown) return j.shutdown;
    const task = j.shutdown = runner().then(r => r.shutdown(j.session)).finally(() => this.cleanups.delete(task));
    this.cleanups.add(task);
    return task;
  }
  evict(all = false) {
    // A memory-only conversation needs its owners for discovery and resume.
    const keep = new Set<string>();
    if (!all) for (const j of this.jobs.values()) if ((j.session && !j.sessionFile) || retained(j)) {
      for (let p: Owner | undefined = j; p && !p.program; p = p.owner) keep.add(p.id);
    }
    // A retained lead still lists the workers that survived its failure.
    // Keep those results collectable, including across nested failures.
    for (const id of keep) for (const child of this.jobs.get(id)?.survivors ?? []) keep.add(child.id);
    const cutoff = Date.now() - 600000;
    let next = Infinity;
    for (const j of this.jobs.values()) {
      const first = root(j);
      const top = first.program ? first : this.jobs.get(first.id) ?? first;
      if (!all) {
        if (keep.has(j.id) || this.pending.has(j) || !j.settled || j.abandoned || !top.settled) continue;
        if (top.completedAt && top.completedAt > cutoff) {
          next = Math.min(next, top.completedAt - cutoff);
          continue;
        }
      }
      this.jobs.delete(j.id);
      j.owner?.lineage.agentIds?.delete(j.id);
      this.shutdown(j);
    }
    return next;
  }
  async close() {
    const running = this.running();
    for (const j of running) this.stop(j, 'session_end');
    try { this.unmount(); }
    finally {
      await Promise.all(running.map(j => j.done));
      this.evict(true);
      await Promise.all([...this.cleanups, this.files.reset()]);
      this.pending.clear();
    }
  }
}
