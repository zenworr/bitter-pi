'use strict';
const { randomUUID } = require('node:crypto');
const { registerSessionResourceCleanup, loadActivity } = require('./host.cjs');
const { CHANGED, REQUEST } = require('./status.cjs');
const { roster } = require('./roster.cjs');
const { delivery, RETAINED } = require('./notices.cjs');
const { snapshots } = require('../shared/snapshots.cjs');
const { readOutput, capResult } = require('./output.cjs');
const { outputFiles } = require('./files.cjs');
const { later, cancel: cancelTimer } = require('./timer.cjs');
const { run } = require('./run.cjs');

/** @import { ExtensionAPI, ExtensionContext, ExtensionToolContext, ToolDefinition } from '@earendil-works/pi-coding-agent' */
/** @import { JobBridge, Lineage } from '../shared/children.ts' */
/** @import { Job, Caller, StatusRequest, Status } from './types.ts' */
/** @import { Params } from './index.cjs' */

/** @returns {PromiseWithResolvers<void>} */
const latch = () => Promise.withResolvers();
/** @param {Job} j */
const live = j => j.state !== 'finished' || j.wake === 'pending';
/** @param {Job} j */
function metadata(j) {
  const { id, state, wake, startedAt, endedAt, label, deliveryError, bytes, exitCode, signal, reason } = j;
  return {
    id, state, wake, startedAt, endedAt, label, deliveryError, bytes,
    exitCode: exitCode ?? null, signal: signal ?? null, reason,
    ...(endedAt === undefined ? {} : { durationMs: endedAt - startedAt }),
  };
}

/** @param {Lineage | undefined} node @param {Lineage} ancestor */
function below(node, ancestor) {
  for (; node; node = node.parent) if (node === ancestor) return true;
  return false;
}

/** @param {ExtensionAPI} pi @param {Parameters<typeof delivery>[5]} [showIdle]
 * @param {(caller: Caller) => ToolDefinition[]} [programTools] */
function controller(pi, showIdle, programTools) {
  /** @type {Map<string, Job>} */ const records = new Map();
  // Cleanup can briefly outlive a branch. Pending jobs stay in completion order.
  /** @type {Set<Job>} */ const processes = new Set();
  /** @type {Set<Job>} */ const pending = new Set();
  /** @type {Set<Job>} */ const retained = new Set();
  /** @type {ExtensionContext | undefined} */ let ctx;
  /** @type {ReturnType<typeof roster> | undefined} */ let panel;
  const files = outputFiles();
  let sessionId = '', generation = 0;
  let scheduled = false, closing = false, uncertain = false;
  // Delivery hooks live with their recipient, records with the root. A parked
  // session has no route, even when a later invocation reuses its agent ID.
  /** @type {Map<Lineage, ReturnType<typeof delivery>>} */ const routes = new Map();
  /** @param {Job} j @returns {ReturnType<typeof delivery>} */
  function recipient(j) {
    for (let node = j.line.parent; node; node = node.parent) {
      const route = routes.get(node);
      if (route) return route;
    }
    return notices;
  }
  /** @param {Job} j */
  function take(j) { j.wake = 'sent'; retain(j); }
  const notices = delivery(pi, () => ctx, () => [...pending].filter(j => recipient(j) === notices), take, changed, showIdle);

  /** @param {unknown} data @param {(api: ExtensionAPI, caller: Caller) => void} install */
  function bind(data, install) {
    const { root, line, attach } = /** @type {{root: ExtensionContext['sessionManager'], line: Lineage, attach: (bridge: JobBridge) => void}} */ (data);
    if (!ctx || root !== ctx.sessionManager || closing) return;
    line.generation = line.parent?.generation ?? generation; // Capture before the agent waits for a slot.
    attach(bridge(install));
  }
  /** @param {(api: ExtensionAPI, caller: Caller) => void} install @returns {JobBridge} */
  function bridge(install) {
    /** @type {Caller} */ const caller = { generation };
    /** @type {ReturnType<typeof delivery>} */ let route;
    return {
      install(api) {
        caller.pi = api;
        install(api, caller);
        // Child turns accept evidence at the normal steering boundaries only.
        // Never start a new turn in a session its runner may already have parked.
        route = delivery(api, () => undefined, () => [...pending].filter(j => recipient(j) === route), take, changed);
      },
      open(line) {
        if (line.generation !== generation) return;
        caller.line = line;
        caller.generation = generation;
        routes.set(line, route);
      },
      close() {
        if (!caller.line) return;
        const line = caller.line;
        caller.line = undefined;
        void caller.lists?.reset().catch(console.error);
        if (!routes.delete(line)) return;
        route.reset();
        for (const j of pending) if (below(j.line, line)) {
          delete j.deliveryError;
          arm(j);
        }
        for (const j of processes) if (j.wake === 'enabled' && below(j.line, line)) arm(j);
        changed();
      },
    };
  }

  /** @returns {Status} */
  function snapshot() {
    const busy = !!(uncertain || closing || processes.size || pending.size || notices.pending());
    return { sessionId, busy, visibleCount: panel ? 0 : [...records.values()].filter(live).length };
  }
  function releasePanel() {
    if (!panel) return;
    try { panel.update([]); } catch { /* The host may have disposed the UI. */ }
    panel.release();
    panel = undefined;
  }
  /** @type {Set<ReturnType<typeof delivery>>} */ const watching = new Set();
  /** @param {Job} j */
  function arm(j) {
    const route = recipient(j);
    watching.add(route);
    route.watch();
    if (j.wake === 'pending') route.notify();
  }
  function changed() {
    if (scheduled) return;
    scheduled = true;
    queueMicrotask(() => {
      scheduled = false;
      if (!ctx) return;
      if (watching.size) {
        const ready = new Set([...pending].map(recipient));
        const waiting = new Set([...processes].filter(j => j.wake === 'enabled').map(recipient));
        for (const route of watching) if (!ready.has(route)) {
          route.unwatch(waiting.has(route));
          if (!waiting.has(route)) watching.delete(route);
        }
      }
      if (panel) {
        try { panel.update([...records.values()].filter(live)); }
        catch { releasePanel(); }
      }
      pi.events.emit(CHANGED, snapshot());
    });
  }
  pi.events.on(REQUEST, data => {
    const r = /** @type {StatusRequest | undefined} */ (data);
    if (ctx && r?.sessionId === sessionId && typeof r.respond === 'function') r.respond(snapshot());
  });

  /** @param {string} id */
  function get(id) {
    const j = records.get(id);
    if (!j) throw Error('unknown_handle: unknown or expired job');
    return j;
  }
  // Start retention when the result becomes inactive, not at process exit:
  // a delayed notice must not point at a log evicted by newer completions.
  /** @param {Job} j */
  function retain(j) {
    pending.delete(j);
    retained.add(j);
    if (retained.size <= RETAINED) return;
    const oldest = retained.values().next().value;
    if (oldest) {
      retained.delete(oldest);
      records.delete(oldest.id);
      files.remove(oldest.file);
    }
  }
  /** @param {Job} j */
  function complete(j) {
    if (j.wake === 'off') return retain(j);
    retained.delete(j);
    j.wake = 'pending';
    pending.add(j);
    arm(j);
  }

  /** @param {Job} j @param {boolean} enabled */
  function toggle(j, enabled) {
    if (j.wake === 'sent' || j.proposed || enabled === (j.wake !== 'off')) return false;
    if (enabled) arm(j);
    j.wake = enabled ? 'enabled' : 'off';
    delete j.deliveryError;
    if (j.state === 'finished') complete(j);
    changed();
    return true;
  }
  // Tool results can combine several models. Pi requires strings for both
  // identity fields; leave them empty when the SDK supplies no attribution.
  /** @typedef {Parameters<ExtensionAPI['appendUsage']>[0]} Charge */
  /** @type {Map<string, Charge[]>} */ const parked = new Map();
  /** @param {string | null} anchor */
  function here(anchor) {
    if (!anchor) return true;
    const sm = ctx?.sessionManager;
    for (let entry = sm?.getLeafEntry(); entry; entry = entry.parentId ? sm?.getEntry(entry.parentId) : undefined)
      if (entry.id === anchor) return true;
    return false;
  }
  /** @param {Job} j @returns {import('./javascript.cjs').Options['usage']} */
  function meter(j) {
    const { anchor } = j.line;
    return (usage, provider = '', model = '') => {
      if (!ctx || (!usage.totalTokens && !usage.cost.total)) return;
      const record = { kind: 'job', note: j.id, provider, model, usage };
      if (!anchor || here(anchor)) return pi.appendUsage(record);
      const charges = parked.get(anchor) ?? [];
      charges.push(record);
      parked.set(anchor, charges);
    };
  }
  /** @param {Caller} caller @param {Lineage | undefined} line @param {string} [id] */
  function authorize(caller, line, id) {
    if (closing || !ctx || !line || line !== caller.line || caller.generation !== generation)
      throw Error('unavailable: session changed');
    for (let node = /** @type {Lineage | undefined} */ (line); node; node = node.parent) if (node.cancelled) throw Error('unavailable: owner stopped');
    if (id && !below(get(id).line.parent, line)) throw Error('unknown_handle: unknown or expired job');
  }
  /** @param {ExtensionContext} c @param {Caller} [caller] */
  function assertOwner(c, caller) {
    if (caller) return authorize(caller, caller.line);
    if (closing || !ctx || c.sessionManager.getSessionId() !== sessionId) throw Error('unavailable: session changed');
  }
  /** @param {Params<'run'>} p @param {ExtensionToolContext} c @param {AbortSignal} [signal] @param {Caller} [caller] */
  async function start(p, c, signal, caller) {
    const gen = generation, parent = caller?.line;
    await Promise.resolve(); // Let a concurrent stop invalidate a queued launch.
    signal?.throwIfAborted();
    assertOwner(c, caller);
    if (gen !== generation || caller?.line !== parent) throw Error('unavailable: session changed');
    if (('code' in p) === ('command' in p) || !(p.code ?? p.command)?.trim())
      throw Error('invalid: supply exactly one non-empty command or code');
    if (p.command && process.platform === 'win32') throw Error('invalid: Bash jobs require POSIX');
    const api = caller?.pi ?? pi;
    if (p.code && !api.getActiveTools?.().includes('codemode')) throw Error('unavailable: Code Mode is disabled');
    const script = p.code ? require('./javascript.cjs').capture(c, api, caller?.program) : undefined;
    /** @type {Lineage} */
    const line = { parent, generation, excludeTools: parent?.excludeTools, depth: parent?.depth ?? 0,
      allowedSubagents: parent ? parent.allowedSubagents : 'all',
      anchor: parent ? parent.anchor : ctx?.sessionManager.getLeafId?.() ?? null };
    const { promise, resolve } = latch();
    /** @type {Job} */
    const j = {
      id: 'job_' + randomUUID(), line, label: p.label, state: 'starting', startedAt: Date.now(), done: promise,
      tail: Buffer.alloc(0), bytes: 0, incomplete: false, wake: 'off',
    };
    if (p.timeoutSeconds) j.deadlineAt = j.startedAt + p.timeoutSeconds * 1000;
    records.set(j.id, j);
    processes.add(j);
    if (p.wakeOnExit) toggle(j, true);
    changed();
    function done() {
      processes.delete(j);
      resolve();
      j.readers?.forEach(wake => wake());
      if (j.reason === 'cleanup_error') uncertain = true;
      if (records.has(j.id)) complete(j);
      changed();
    }
    try {
      if (p.code && script) {
        /** @type {Caller} */ const scope = { generation, line };
        require('./javascript.cjs').runProgram(j, p.code, script, pi, /** @type {ExtensionContext} */ (ctx).sessionManager, scope, programTools?.(scope) ?? [], meter(j),
          changed, done, files.stream(j));
      } else run(j, p.command ?? '', c.cwd, p.timeoutSeconds, changed, done, files.stream(j));
    }
    catch (e) {
      j.state = 'finished';
      j.reason = 'start_error';
      j.error = e && typeof e === 'object' && 'code' in e && typeof e.code === 'string' ? e.code : 'spawn failed';
      j.endedAt = Date.now();
      done();
    }
    return { id: j.id };
  }
  /** @param {Params<'watch'>} p @param {ExtensionContext} c @param {AbortSignal} [_signal] @param {Caller} [caller] */
  function watch(p, c, _signal, caller) {
    assertOwner(c, caller);
    if (typeof p.enabled !== 'boolean') throw Error('invalid: expected enabled');
    const j = get(p.id);
    return { id: j.id, changed: toggle(j, p.enabled), wake: j.wake };
  }
  /** @param {Job} j @param {number} seconds @param {AbortSignal} [signal] */
  async function wait(j, seconds, signal) {
    signal?.throwIfAborted();
    const { promise, resolve } = latch();
    (j.readers ??= new Set()).add(resolve);
    const timer = later(resolve, seconds * 1000);
    const abort = () => resolve();
    signal?.addEventListener('abort', abort, { once: true });
    try { await promise; }
    finally {
      cancelTimer(timer);
      signal?.removeEventListener('abort', abort);
      j.readers.delete(resolve);
    }
    signal?.throwIfAborted();
  }
  /** @param {Params<'read'>} p */
  function read(p) {
    const j = get(p.id);
    return { ...metadata(j), error: j.error, ...(p.view === 'status' ? {} : readOutput(j, p.cursor)) };
  }
  /** @param {Params<'read'>} p @param {ExtensionContext} _ @param {AbortSignal} [signal] */
  async function readTool(p, _, signal) {
    if (p.view !== undefined && (p.view !== 'status' || p.cursor !== undefined))
      throw Error('invalid: choose status or cursor');
    if (p.waitSeconds) {
      const j = get(p.id);
      if (j.state !== 'finished') await wait(j, p.waitSeconds, signal);
    }
    return capResult(read(p));
  }
  const warning = () => uncertain ? { warning: 'Job cleanup could not be confirmed; inspect the host before a manual reload.' } : {};
  /** @type {Pick<Caller, 'pi' | 'lists'>} */ const root = { pi };
  /** @type {Set<() => Promise<void>>} */ const cleanups = new Set();
  /** @param {Pick<Caller, 'pi' | 'lists'>} owner */
  function listings(owner) {
    const store = snapshots('jobs');
    const api = owner.pi ?? pi;
    const off = [api.on('agent_end', close)];
    if (owner !== root) off.push(api.on('session_tree', close), api.on('session_shutdown', close));
    async function close() {
      if (!cleanups.delete(close)) return;
      for (const stop of off) stop?.();
      owner.lists = undefined;
      return store.reset();
    }
    cleanups.add(close);
    return { ...store, reset: close };
  }
  /** @param {Params<'list'>} _ @param {ExtensionContext} c @param {AbortSignal} [signal] @param {Caller} [caller] */
  async function list(_, c, signal, caller) {
    if (!caller) assertOwner(c);
    if (notices.moved()) throw Error('unavailable: session changed');
    const owner = caller ?? root;
    const store = (owner.lists ??= listings(owner));
    const rows = [];
    for (const j of records.values()) {
      if (caller?.line && !below(j.line.parent, caller.line)) continue;
      rows.push({ ...metadata(j), outputFile: j.file, outputFileError: j.fileError, outputIncomplete: j.incomplete });
    }
    return { ...warning(), ...await store.write(rows, signal) };
  }
  /** @param {Lineage} line */
  function cancelTree(line) {
    line.cancelled = true;
    for (const j of records.values()) if (below(j.line, line)) {
      j.stop?.('cancelled');
      // An unaccepted child draft must not be handed off after explicit cancellation.
      j.proposed = false;
      toggle(j, false);
    }
  }
  pi.events.on('bitter-pi:jobs:cancel', line => cancelTree(/** @type {Lineage} */ (line)));
  /** @param {Params<'cancel'>} p */
  function cancel(p) {
    const j = get(p.id);
    const disabled = toggle(j, false);
    const stopped = !!j.stop?.('cancelled');
    if (stopped) cancelTree(j.line);
    return { id: j.id, changed: disabled || stopped, state: j.state };
  }

  async function reset(shutdown = false) {
    closing = true;
    generation++;
    notices.reset();
    for (const route of routes.values()) route.reset();
    routes.clear();
    watching.clear();
    pending.clear();
    retained.clear();
    records.clear();
    if (shutdown) releasePanel();
    const work = [...processes];
    for (const j of work) { j.line.cancelled = true; j.wake = 'off'; j.stop?.('cancelled'); }
    changed();
    if (cleanups.size) await Promise.all([...cleanups].map(close => close().catch(console.error)));
    if (work.length) {
      const { promise, resolve } = latch();
      // Navigation can leave cleanup in processes. Shutdown has to drain it here.
      const timer = setTimeout(resolve, shutdown ? 9000 : 1500);
      await Promise.race([Promise.all(work.map(j => j.done)), promise]);
      clearTimeout(timer);
      if (shutdown && work.some(j => processes.has(j))) uncertain = true;
    }
    files.clear();
    closing = shutdown;
    if (ctx) pi.events.emit(CHANGED, snapshot());
    if (shutdown) ctx = undefined;
  }
  /** @type {(() => void) | undefined} */ let offDispose;
  pi.on('session_start', async (_, c) => {
    ctx = c;
    sessionId = c.sessionManager.getSessionId();
    closing = false;
    offDispose?.();
    const owner = sessionId;
    offDispose = registerSessionResourceCleanup(id => {
      if (id !== undefined && id !== owner) return;
      offDispose?.();
      offDispose = undefined;
      ctx = undefined;
      void reset(true);
    });
    if (c.mode === 'tui' && c.hasUI && !panel) {
      const layout = await loadActivity();
      if (ctx !== c) return;
      panel = roster(pi, c.ui, layout);
    }
    changed();
  });
  pi.on('session_tree', async () => {
    await reset();
    for (const [anchor, charges] of parked) if (here(anchor)) {
      parked.delete(anchor);
      for (const record of charges) pi.appendUsage(record);
    }
  });
  pi.on('session_shutdown', () => {
    offDispose?.();
    offDispose = undefined;
    return reset(true);
  });
  /** @param {string} id */
  function card(id) {
    const j = records.get(id);
    if (!j) return;
    const { label, state, deadlineAt, wake, deliveryError } = j;
    return { label, state, deadlineAt, wake, deliveryError };
  }
  return { bind, authorize, start, retry: notices.retry, watch, read, readTool, list, cancel, snapshot, card,
    activity: () => ({ ...warning(), items: [...records.values()].filter(live) }),
    inspectItem: records.get.bind(records), inspectAll: () => ({ ...warning(), items: [...records.values()] }) };
}
module.exports = { controller };
