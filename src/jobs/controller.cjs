'use strict';
const { randomUUID } = require('node:crypto');
const { bashEnv, onDispose, launchTurns, loadActivity, processes, mail } = require('./host.cjs');
const { CHANGED, REQUEST, START, END } = require('./status.cjs');
const { roster } = require('./roster.cjs');
const { clean, render, report } = require('./notices.cjs');
const { snapshots } = require('../shared/snapshots.cjs');
const { readOutput, capResult } = require('./output.cjs');
const { outputFiles } = require('./files.cjs');
const { run } = require('./run.cjs');
const empty = Buffer.alloc(0);

/** @import { ExtensionAPI, ExtensionContext, ExtensionToolContext, ToolDefinition } from '@earendil-works/pi-coding-agent' */
/** @import { Lineage } from '../shared/children.ts' */
/** @import { Processes } from '../shared/processes.ts' */
/** @import { Job, JobStart, JobEnd, Caller, StatusRequest, Status } from './types.ts' */
/** @import { Params } from './index.cjs' */

/** @param {ExtensionAPI} pi
 * @param {(caller: Caller) => ToolDefinition[]} programTools
 * @param {(api: ExtensionAPI, caller: Caller) => void} install */
function controller(pi, programTools, install) {
  /** @type {Map<string, Job>} */ const records = new Map();
  /** @type {Map<string, Set<Job>>} */ const byOwner = new Map();
  /** @type {Set<Job>} */ const active = new Set();
  // Branch changes hide work immediately, but shutdown must still drain it.
  /** @type {Set<Job>} */ const detached = new Set();
  /** @type {Set<Job>} */ const pending = new Set();
  /** @type {Processes} */ let hub;
  /** @type {ReturnType<typeof roster> | undefined} */ let panel;
  const files = outputFiles();
  let sessionId = '';
  const spawnTurn = launchTurns();
  /** @type {(() => void) | undefined} */ let drained;
  let scheduled = false, closing = false, uncertain = false, disposed = false;

  // The root owns all records. Index other owners by ID across invocations;
  // cancellation and delivery still follow the original lineage.
  /** @param {Job} j @param {boolean} add */
  function index(j, add) {
    for (let p = j.line.parent; p?.parent; p = p.parent) {
      const jobs = byOwner.get(p.id);
      if (add) {
        if (jobs) jobs.add(j);
        else byOwner.set(p.id, new Set([j]));
      } else if (jobs?.delete(j) && !jobs.size) byOwner.delete(p.id);
    }
  }

  // Processes closes the inbox and discards notices before our shutdown handler runs.
  const shuttingDown = () => closing || hub?.root.box?.closed;

  /** @returns {Status} */
  function snapshot() {
    const running = !!(active.size || detached.size);
    const stopping = shuttingDown();
    return { sessionId, running, busy: !!(running || stopping || pending.size || hub?.root.box?.first()),
      visibleCount: panel || stopping ? 0 : active.size + pending.size };
  }
  function releasePanel() {
    if (!panel) return;
    try { if (!disposed) panel.update([]); } catch { /* The host may have disposed the UI. */ }
    panel.release(disposed); panel = undefined;
  }
  function changed() {
    if (scheduled) return;
    scheduled = true;
    queueMicrotask(() => {
      scheduled = false;
      if (shuttingDown()) return;
      if (panel) {
        try { panel.update(active, pending); }
        catch { releasePanel(); }
      }
      pi.events.emit(CHANGED, snapshot());
    });
  }
  const offStatus = pi.events.on(REQUEST, data => {
    const r = /** @type {StatusRequest | undefined} */ (data);
    if (hub && r?.sessionId === sessionId && typeof r.respond === 'function') r.respond(snapshot());
  });

  /** @typedef {Parameters<ExtensionAPI['appendUsage']>[0] & {note: string}} Charge */
  // An append may have committed before throwing. Report it without replaying
  // the charge, masking execution failures or interrupting later appends.
  /** @param {Charge} charge */
  function publish(charge) {
    try { pi.appendUsage(charge); }
    catch (e) {
      const message = 'Could not confirm that this job\'s model usage was recorded: ' + clean(e instanceof Error ? e.message : String(e)).slice(-400);
      const job = records.get(charge.note);
      if (!job) console.error(charge.note + ': ' + message);
      else job.error = job.error ? job.error + '; ' + message : message;
    }
  }
  /** @type {Map<string, Charge[]>} */ const parked = new Map();
  /** @param {Job} j @returns {import('./javascript.cjs').Options['usage']} */
  function meter(j) {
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

  /** @param {string} call @param {Params} p @param {ExtensionToolContext} ctx @param {AbortSignal} [signal] @param {Caller} [caller] */
  async function start(call, p, ctx, signal, caller) {
    if (p.command) await spawnTurn();
    signal?.throwIfAborted();
    if (closing || !hub || (caller ? !caller.line : ctx.sessionManager !== hub.ctx.sessionManager))
      throw Error('unavailable: session changed');
    const parent = hub.check(caller?.line ?? hub.root);
    if (('code' in p) === ('command' in p) || !(p.code ?? p.command)?.trim())
      throw Error('invalid: supply exactly one non-empty command or code');
    if (p.command && process.platform === 'win32') throw Error('invalid: Bash jobs require POSIX');
    if (p.code && p.stdin) throw Error('invalid: stdin requires a Bash command');
    const api = caller?.pi ?? pi;
    if (p.code && !api.getActiveTools?.().includes('codemode')) throw Error('unavailable: Code Mode is disabled');
    const script = p.code ? require('./javascript.cjs').capture(ctx, api, caller?.program) : undefined;
    const id = 'job_' + randomUUID();
    /** @type {Lineage} */
    const line = { id, parent, excludeTools: parent.excludeTools, depth: parent.depth,
      allowedSubagents: parent.allowedSubagents, box: script ? new mail.Inbox() : undefined,
      anchor: caller ? parent.anchor : hub.position(call) };
    const createdAt = Date.now();
    /** @type {Job} */
    const j = { id, line, kind: script ? 'javascript' : 'bash', cwd: ctx.cwd, createdAt, label: p.label,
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
    /** @returns {JobStart} */
    const identity = () => ({ sessionId, id, kind: j.kind, parentId: parent.id, parentInvocation: parent.invocation });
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
      if (!disposed) {
        /** @type {JobEnd} */ const end = { ...identity(), reason: /** @type {JobEnd['reason']} */ (j.reason),
          exitCode: j.exitCode ?? null, signal: j.signal ?? null };
        pi.events.emit(END, end);
      }
      if (drained && !active.size && !detached.size) drained();
      changed();
    }
    const out = files.stream(j);
    try {
      if (p.code && script) {
        const lists = snapshots('processes');
        /** @type {Caller} */ const scope = { line, lists };
        const tools = [...programTools(scope), ...hub.tools(() => /** @type {Lineage} */ (scope.line), lists)];
        require('./javascript.cjs').runProgram(j, p.code, script, pi, hub.ctx.sessionManager, scope, tools, meter(j),
          changed, done, out);
      } else run(j, p.command ?? '', ctx.cwd, p.timeoutSeconds, changed, done, out, p.stdin, bashEnv(ctx));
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
  /** @param {string} id */
  function get(id) {
    const j = records.get(id);
    if (!j) throw Error('Unknown job.');
    return j;
  }
  /** @param {Job} j @param {Lineage} who */
  function target(j, who) {
    const controlled = who === hub.root || !!byOwner.get(who.id)?.has(j);
    return { line: j.line, controlled, write: j.write,
      /** @param {boolean} output */
      view(output) {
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
  /** @param {{id:string}} p */
  function read({ id }) { return readOutput(get(id)); }
  /** @param {Job} j */
  function cancel(j) {
    if (records.get(j.id) === j && !j.reason && !j.line.done && !j.line.cancelled) mail.cancelTree(j.line, 'user');
  }
  const warning = () => uncertain ? { warning: 'A job may still be running. Before /reload, check the computer running Pi for commands the job started.' } : {};

  /** @param {Set<string>} path */
  async function navigate(path) {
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
  async function shutdown() {
    if (closing) return;
    closing = true;
    releasePanel();
    for (const j of [...active, ...detached, ...pending]) mail.cancelTree(j.line);
    records.clear();
    byOwner.clear();
    if (active.size || detached.size) {
      // Admission is closed. Only the last completion needs to wake shutdown.
      /** @type {PromiseWithResolvers<void>} */ const end = Promise.withResolvers();
      drained = end.resolve;
      const timer = setTimeout(drained, 9000);
      await end.promise;
      clearTimeout(timer);
      drained = undefined;
      if (active.size || detached.size) uncertain = true;
    }
    disposed = true; // Pi rejects events from a job that outlives this drain.
    await files.clear();
    if (uncertain && offDispose) report(hub.ctx, 'A job may still be running. Check the computer running Pi for commands the job started.', 'warning');
    offStatus?.();
  }
  /** @type {(() => void) | undefined} */ let offDispose;
  pi.on('session_start', async (_, ctx) => {
    sessionId = ctx.sessionManager.getSessionId();
    hub = processes(pi, ctx);
    if (hub.root.box) hub.root.box.occupied = changed;
    // Disconnect waiters before draining jobs. A shutdown isn't a branch change:
    // final usage still belongs to the selected path.
    // An end listener can dispose the SDK session while other jobs drain.
    pi.on('session_shutdown', () => shutdown().finally(() => offDispose?.()));
    hub.jobs = {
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
    offDispose?.();
    offDispose = onDispose(pi, sessionId, () => {
      disposed = true; // SDK disposal invalidates Pi before cleanup.
      offDispose = undefined;
      void shutdown().catch(console.error);
    });
    if (ctx.mode === 'tui' && ctx.hasUI && !panel) {
      const layout = await loadActivity();
      if (!closing) panel = roster(pi, ctx.ui, layout);
    }
    changed();
  });
  return { start, read, cancel, snapshot, monitor: (/** @type {boolean} */ open) => hub.delivery.monitor(open),
    activity: () => ({ ...warning(), items: [...active, ...pending] }),
    warning, inspectItem: records.get.bind(records), inspectAll: () => ({ ...warning(), items: [...records.values()] }) };
}
module.exports = { controller };
