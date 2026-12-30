import { randomUUID } from 'node:crypto';
import { bashEnv } from '../shared/workers.ts';
import { launchTurns } from '../shared/children.ts';
import { join as processes } from '../shared/processes.ts';
import * as mail from '../shared/mail.ts';
import { capture, runProgram } from './javascript.ts';
import { CHANGED, REQUEST, START, END } from './status.ts';
import { roster } from './roster.ts';
import { clean, render } from './notices.ts';
import { notify } from '../shared/notify.ts';
import { snapshots } from '../shared/snapshots.ts';
import { readOutput, capResult } from './output.ts';
import { outputFiles } from './files.ts';
import { run } from './run.ts';
import type { ExtensionAPI, ExtensionToolContext, ToolDefinition } from '@earendil-works/pi-coding-agent';
import type { Lineage } from '../shared/children.ts';
import type { Processes } from '../shared/processes.ts';
import type { Job, JobStart, JobEnd, Caller, StatusRequest, Status } from './types.ts';
import type { Params } from './index.ts';
import type { JobInputs } from '../shared/inputs.ts';
import type { Options } from './program.ts';

const empty = Buffer.alloc(0);

export function controller(pi: ExtensionAPI, programTools: (caller: Caller) => ToolDefinition[],
  install: (api: ExtensionAPI, caller: Caller) => void, inputs?: JobInputs) {
  const records: Map<string, Job> = new Map();
  const byOwner: Map<string, Set<Job>> = new Map();
  const active: Set<Job> = new Set();
  // Branch changes hide work immediately, but shutdown must still drain it.
  const detached: Set<Job> = new Set();
  const pending: Set<Job> = new Set();
  let hub: Processes;
  let panel: ReturnType<typeof roster> | undefined;
  const files = outputFiles();
  let sessionId = '';
  const spawnTurn = launchTurns();
  const startProgram = launchTurns();
  const scriptOnly = !!inputs && !inputs.localBash;
  let drained: (() => void) | undefined;
  let scheduled = false, uncertain = false, drainedOrExpired = false;

  // The root owns all records. Index other owners by ID across invocations;
  // cancellation and delivery still follow the original lineage.
  function index(j: Job, add: boolean) {
    for (let p = j.line.parent; p?.parent; p = p.parent) {
      const jobs = byOwner.get(p.id);
      if (add) {
        if (jobs) jobs.add(j);
        else byOwner.set(p.id, new Set([j]));
      } else if (jobs?.delete(j) && !jobs.size) byOwner.delete(p.id);
    }
  }

  function snapshot(): Status {
    const running = !!(active.size || detached.size);
    const stopping = hub?.closed;
    return { sessionId, running, busy: !!(running || stopping || pending.size || hub?.root.box?.first()),
      visibleCount: panel || stopping ? 0 : active.size + pending.size };
  }
  function releasePanel() {
    if (!panel) return;
    try { if (!hub.disposed) panel.update([]); } catch { /* The host may have disposed the UI. */ }
    panel.release(hub.disposed); panel = undefined;
  }
  function changed() {
    if (scheduled) return;
    scheduled = true;
    queueMicrotask(() => {
      scheduled = false;
      if (hub?.closed) return;
      if (panel) {
        try { panel.update(active, pending); }
        catch { releasePanel(); }
      }
      pi.events.emit(CHANGED, snapshot());
    });
  }
  const offStatus = pi.events.on(REQUEST, data => {
    const r = data as StatusRequest | undefined;
    if (hub && r?.sessionId === sessionId && typeof r.respond === 'function') r.respond(snapshot());
  });

  type Charge = Parameters<ExtensionAPI['appendUsage']>[0] & { note: string };
  // An append may have committed before throwing. Report it without replaying
  // the charge, masking execution failures or interrupting later appends.
  function publish(charge: Charge) {
    try { pi.appendUsage(charge); }
    catch (e) {
      const message = 'Could not confirm that this job\'s model usage was recorded: ' + clean(e instanceof Error ? e.message : String(e)).slice(-400);
      const job = records.get(charge.note);
      if (!job) console.error(charge.note + ': ' + message);
      else job.error = job.error ? job.error + '; ' + message : message;
    }
  }
  const parked: Map<string, Charge[]> = new Map();
  function meter(j: Job): Options['usage'] {
    return (usage, provider = '', model = '') => {
      if (!usage.totalTokens && !usage.cost.total) return;
      const record = { kind: 'job', note: j.id, provider, model, usage };
      const { anchor } = j.line;
      if (!anchor || (!j.line.away && !hub.moved())) return publish(record);
      const charges = parked.get(anchor) ?? [];
      charges.push(record);
      parked.set(anchor, charges);
    };
  }

  async function start(call: string, p: Params, ctx: ExtensionToolContext, signal?: AbortSignal, caller?: Caller) {
    if (scriptOnly && ('command' in p || 'stdin' in p)) throw Error('unavailable: SDK jobs accept JavaScript code only');
    if (p.command) await spawnTurn();
    signal?.throwIfAborted();
    if (!hub || hub.closed || (caller ? !caller.line : ctx.sessionManager !== hub.ctx.sessionManager))
      throw Error('unavailable: session changed');
    const parent = hub.check(caller?.line ?? hub.root);
    const input = p.code ?? p.command;
    if (('code' in p) === ('command' in p) || !input?.trim())
      throw Error('invalid: supply exactly one non-empty command or code');
    if (p.command && process.platform === 'win32') throw Error('invalid: Bash jobs require POSIX');
    if (p.code && p.stdin) throw Error('invalid: stdin requires a Bash command');
    const api = caller?.pi ?? pi;
    const script = p.code ? capture(ctx, api, caller?.program, inputs) : undefined;
    const id = 'job_' + randomUUID();
    const line: Lineage = { id, parent, excludeTools: parent.excludeTools, depth: parent.depth,
      allowedSubagents: parent.allowedSubagents, box: script ? new mail.Inbox() : undefined,
      anchor: caller ? parent.anchor : hub.position(call) };
    const createdAt = Date.now();
    const j: Job = { id, line, kind: script ? 'javascript' : 'bash', cwd: ctx.cwd, createdAt, label: p.label,
      state: 'starting', tail: empty, bytes: 0, incomplete: false, wake: p.notify ? 'enabled' : 'off' };
    if (p.timeoutSeconds) j.deadlineAt = createdAt + p.timeoutSeconds * 1000;
    records.set(id, j);
    index(j, true);
    active.add(j);
    mail.attach(line, () => {
      if (line.cancelled !== 'user') j.wake = 'off';
      if (j.stop?.('cancelled') && line.cancelled === 'user') j.stopReason = 'user';
    });
    // Listeners share each payload and can change it. Never reuse one.
    const identity = (): JobStart => ({ sessionId, id, kind: j.kind, parentId: parent.id, parentInvocation: parent.invocation });
    changed();
    function done() {
      if (!active.delete(j)) detached.delete(j);
      if (j.reason === 'cleanup_error') uncertain = true;
      if (j.wake === 'enabled' && !line.away) {
        j.wake = 'pending'; pending.add(j);
        mail.finish(line, render(j), sent => {
          j.wake = sent ? 'sent' : 'off'; pending.delete(j); changed();
        });
      } else mail.finish(line);
      if (j.file) j.tail = empty;
      if (!hub.disposed && !drainedOrExpired) {
        const end: JobEnd = { ...identity(), reason: j.reason!,
          exitCode: j.exitCode ?? null, signal: j.signal ?? null };
        pi.events.emit(END, end);
      }
      if (drained && !active.size && !detached.size) drained();
      changed();
    }
    const out = files.stream(j);
    try {
      if (script) {
        const lists = snapshots('processes');
        const scope: Caller = { line, lists };
        const tools = [...programTools(scope), ...hub.tools(() => scope.line, lists)];
        runProgram(j, input, script, pi, hub, scope, tools, meter(j),
          changed, done, out, startProgram);
      } else {
        // Node otherwise copies ambient NODE_V8_COVERAGE into even an explicit env.
        const env = inputs ? { NODE_V8_COVERAGE: undefined, ...inputs.localBash } : bashEnv(ctx);
        run(j, input, ctx.cwd, p.timeoutSeconds, changed, done, out, p.stdin, env, !!inputs);
      }
    } catch (e) {
      j.state = 'finished'; j.reason = 'start_error';
      j.error = e instanceof Error ? e.message : String(e);
      j.endedAt = Date.now();
      void out.close().then(done);
    }
    // The job can be stopped now, and every path to done is asynchronous.
    pi.events.emit(START, identity());
    return { id };
  }
  function get(id: string) {
    const j = records.get(id);
    if (!j) throw Error('Unknown job.');
    return j;
  }
  function target(j: Job, who: Lineage) {
    const controlled = who === hub.root || !!byOwner.get(who.id)?.has(j);
    return { line: j.line, controlled, write: j.write,
      view(output: boolean) {
        const { id, kind, state, createdAt, startedAt, endedAt: completedAt, label: name, line } = j;
        const row = { id, kind, state, createdAt, startedAt, completedAt, name,
          parentId: line.parent?.id, parentInvocation: line.parent?.invocation,
          accepts: j.write ? 'stdin' : line.box && !line.box.closed && !line.cancelled ? 'message' : false };
        if (!controlled) return row;
        const { wake: notice, bytes, cwd, error, exitCode, signal, reason, stopReason } = j;
        const owned = { ...row, pendingMessages: line.box?.size, notice, bytes, cwd, error, exitCode: exitCode ?? null, signal: signal ?? null, reason, stopReason,
          durationMs: completedAt !== undefined && startedAt !== undefined ? completedAt - startedAt : undefined };
        if (output) return capResult({ ...owned, ...readOutput(j) });
        return { ...owned, outputFile: j.file, outputFileError: j.fileError, outputIncomplete: j.incomplete };
      } };
  }
  function read({ id }: { id: string }) { return readOutput(get(id)); }
  function cancel(j: Job) {
    if (records.get(j.id) === j && !j.reason && !j.line.done && !j.line.cancelled) mail.cancelTree(j.line, 'user');
  }
  const warning = () => uncertain ? { warning: 'A job may still be running. Before /reload, check the computer running Pi for commands the job started.' } : {};

  async function navigate(path: Set<string>) {
    const removed = [];
    for (const j of records.values()) {
      if (!j.line.anchor || path.has(j.line.anchor)) continue;
      records.delete(j.id);
      index(j, false);
      if (active.delete(j)) detached.add(j);
      j.line.away = true;
      mail.cancelTree(j.line);
      removed.push(j);
    }
    // A cancelled program may still be draining a metered call when the
    // user returns. Its record stays discarded, but its charge belongs here.
    for (const j of detached) if (j.line.anchor) j.line.away = !path.has(j.line.anchor);
    for (const [anchor, charges] of parked) if (path.has(anchor)) {
      parked.delete(anchor);
      for (const charge of charges) publish(charge);
    }
    changed();
    // Unlink only abandoned logs. One long-running process mustn't delay a
    // branch switch or hold up the removal of thousands of completed logs.
    for (let i = 0; i < removed.length; i += 64)
      await Promise.all(removed.slice(i, i + 64).map(j => files.remove(j.file)));
  }
  async function close() {
    for (const j of [...active, ...detached, ...pending]) if (!j.line.cancelled) mail.cancelTree(j.line);
    releasePanel();
    records.clear();
    byOwner.clear();
    if (active.size || detached.size) {
      // Admission is closed. Only the last completion needs to wake shutdown.
      const end: PromiseWithResolvers<void> = Promise.withResolvers();
      drained = end.resolve;
      const timer = setTimeout(drained, 9000);
      await end.promise;
      clearTimeout(timer);
      drained = undefined;
      if (active.size || detached.size) uncertain = true;
    }
    drainedOrExpired = true; // Pi rejects events from a job that outlives this drain.
    await files.clear();
    if (uncertain) notify(hub.disposed ? undefined : hub.ctx, 'A job may still be running. Check the computer running Pi for commands the job started.', 'warning');
    offStatus?.();
  }
  pi.on('session_start', async (_, ctx) => {
    sessionId = ctx.sessionManager.getSessionId();
    hub = processes(pi, ctx, !inputs);
    if (hub.root.box) hub.root.box.occupied = changed;
    hub.jobs = {
      close,
      get live() { return active.size; },
      *anchors() {
        for (const j of records.values()) if (j.line.anchor) yield j.line.anchor;
        for (const j of detached) if (j.line.anchor) yield j.line.anchor;
        yield* parked.keys();
      },
      expectsNotice() {
        for (const j of active) {
          if (j.wake === 'enabled' && !j.line.away && mail.recipient(j.line) === hub.root.box) return true;
        }
        return false;
      },
      install(api, who) { install(api, { pi: api, get line() { return who(); } }); },
      target(id, who) { const j = records.get(id); return j && target(j, who); },
      *rows(who) {
        if (who === hub.root) {
          for (const j of records.values()) yield target(j, who).view(false);
          return;
        }
        const owned = byOwner.get(who.id);
        for (const j of active) if (!owned?.has(j)) yield target(j, who).view(false);
        if (owned) for (const j of owned) yield target(j, who).view(false);
      }, navigate,
    };
    if (ctx.mode === 'tui' && ctx.hasUI && !panel) {
      if (!hub.closed) panel = roster(pi, ctx.ui);
    }
    changed();
  });
  return { scriptOnly, start, read, cancel, snapshot, monitor: (open: boolean) => hub.delivery.monitor(open),
    activity: () => ({ ...warning(), items: [...active, ...pending] }),
    warning, inspectItem: records.get.bind(records), inspectAll: () => ({ ...warning(), items: [...records.values()] }) };
}
