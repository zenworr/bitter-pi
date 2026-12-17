'use strict';
const { randomUUID } = require('node:crypto');
const { registerSessionResourceCleanup, loadActivity } = require('./host.cjs');
const { CHANGED, REQUEST } = require('./status.cjs');
const { roster } = require('./roster.cjs');
const { delivery, RETAINED } = require('./notices.cjs');
const { readOutput } = require('./output.cjs');
const { outputFiles } = require('./files.cjs');
const { later, cancel: cancelTimer } = require('./timer.cjs');
const { run } = require('./run.cjs');

/** @import { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent' */
/** @import { Bridge } from '../agents/types.ts' */
/** @import { Job, StatusRequest, Status } from './types.ts' */
/** @import { Params } from './index.cjs' */

/** @returns {PromiseWithResolvers<void>} */
const latch = () => Promise.withResolvers();
/** @param {Job} j */
const live = j => j.state !== 'finished' || j.wake === 'pending';
/** @param {Job} j */
function metadata(j) {
  const { id, state, wake, startedAt, endedAt, label, deliveryError } = j;
  return { id, state, wake, startedAt, endedAt, label, deliveryError };
}

/** @param {ExtensionAPI} pi @param {Parameters<typeof delivery>[5]} [showIdle] */
function controller(pi, showIdle) {
  /** @type {Map<string, Job>} */ const records = new Map();
  // Physical processes can briefly outlive a branch. Pending jobs stay in completion order.
  /** @type {Set<Job>} */ const processes = new Set();
  /** @type {Set<Job>} */ const pending = new Set();
  /** @type {Set<Job>} */ const retained = new Set();
  /** @type {ExtensionContext | undefined} */ let ctx;
  /** @type {ReturnType<typeof roster> | undefined} */ let panel;
  /** @type {Parameters<ExtensionAPI['sendMessage']>[0] | undefined} */ let activation;
  /** @type {PromiseWithResolvers<void> | undefined} */ let waiter;
  const files = outputFiles();
  let sessionId = '', generation = 0;
  let scheduled = false, closing = false, uncertain = false;
  let child = false, running = false;
  const ready = () => [...pending];
  const watching = () => pending.size > 0 || [...processes].some(j => j.wake === 'enabled');

  // A parked child session outlives its invocation. Let the runner own idle
  // activations so a stopped child cannot restart on its own.
  pi.events.on('bitter-pi:jobs:child', data => {
    const { attach } = /** @type {{ attach: (bridge: Bridge) => void }} */ (data);
    if (child || ctx || typeof attach !== 'function') return;
    child = true;
    attach({
      open() { running = true; },
      poll() {
        if (!running) return;
        const error = ready().find(j => j.deliveryError)?.deliveryError;
        if (error) throw Error(error);
        if (activation) {
          const message = activation;
          activation = undefined;
          return { message };
        }
        if (!watching()) return;
        waiter?.resolve();
        waiter = Promise.withResolvers();
        return { changed: waiter.promise };
      },
      close() {
        if (!running) return;
        running = false;
        generation++;
        activation = undefined;
        notices.reset();
        for (const j of pending) toggle(j, false);
        for (const j of processes) { j.wake = 'off'; j.stop?.('cancelled'); }
        changed();
      },
    });
  });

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
  function changed() {
    if (waiter && (activation || !watching() || ready().some(j => j.deliveryError))) {
      waiter.resolve();
      waiter = undefined;
    }
    if (scheduled) return;
    scheduled = true;
    queueMicrotask(() => {
      scheduled = false;
      if (!ctx) return;
      if (!pending.size) notices.unwatch(watching());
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
    notices.notify();
  }
  const notices = delivery({
    on: pi.on.bind(pi),
    sendMessage(message, options) {
      if (!child) return pi.sendMessage(message, options);
      if (running) { activation = message; changed(); }
    },
  }, () => ctx, ready, j => {
    j.wake = 'sent';
    retain(j);
  }, changed, showIdle);

  /** @param {Job} j @param {boolean} enabled */
  function toggle(j, enabled) {
    if (j.wake === 'sent' || j.proposed || enabled === (j.wake !== 'off')) return false;
    if (enabled) notices.watch();
    j.wake = enabled ? 'enabled' : 'off';
    delete j.deliveryError;
    if (j.state === 'finished') complete(j);
    changed();
    return true;
  }
  /** @param {ExtensionContext} c */
  function assertOwner(c) {
    if (closing || !ctx || (child && !running) || c.sessionManager.getSessionId() !== sessionId)
      throw Error('unavailable: session changed');
  }
  /** @param {Params<'run'>} p @param {ExtensionContext} c @param {AbortSignal} [signal] */
  async function start(p, c, signal) {
    const gen = generation;
    await Promise.resolve(); // Let a concurrent stop invalidate a queued launch.
    signal?.throwIfAborted();
    assertOwner(c);
    if (gen !== generation) throw Error('unavailable: session changed');
    if (process.platform === 'win32' || !p.command.trim()) throw Error('invalid: requires POSIX and a non-empty command');
    const { promise, resolve } = latch();
    /** @type {Job} */
    const j = {
      id: 'job_' + randomUUID(), label: p.label, state: 'starting', startedAt: Date.now(), done: promise,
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
    try { run(j, p.command, c.cwd, p.timeoutSeconds, changed, done, files.stream(j)); }
    catch (e) {
      j.state = 'finished';
      j.reason = 'start_error';
      j.error = e && typeof e === 'object' && 'code' in e && typeof e.code === 'string' ? e.code : 'spawn failed';
      j.endedAt = Date.now();
      done();
    }
    return { id: j.id };
  }
  /** @param {Params<'watch'>} p @param {ExtensionContext} c */
  function watch(p, c) {
    assertOwner(c);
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
    const { bytes, exitCode, signal: exitSignal, reason, error, endedAt } = j;
    return {
      ...metadata(j), bytes, exitCode: exitCode ?? null, signal: exitSignal ?? null, reason, error,
      ...(endedAt === undefined ? {} : { durationMs: endedAt - j.startedAt }),
      ...(p.view === 'status' ? {} : readOutput(j, p.cursor)),
    };
  }
  /** @param {Params<'read'>} p @param {ExtensionContext} _ @param {AbortSignal} [signal] */
  async function readTool(p, _, signal) {
    if (p.view !== undefined && (p.view !== 'status' || p.cursor !== undefined))
      throw Error('invalid: choose status or cursor');
    if (p.waitSeconds) {
      const j = get(p.id);
      if (j.state !== 'finished') await wait(j, p.waitSeconds, signal);
    }
    return read(p);
  }
  const warning = () => uncertain ? { warning: 'Process group cleanup could not be confirmed; inspect the host before a manual reload.' } : {};
  /** @param {Params<'list'>} p */
  function list({ includeFinished, after }) {
    const rows = [...records.values()];
    return { ...warning(), items: (after ? rows.slice(rows.indexOf(get(after)) + 1) : rows)
      .filter(j => includeFinished || live(j)).map(metadata) };
  }
  /** @param {Params<'cancel'>} p */
  function cancel(p) {
    const j = get(p.id);
    const stopped = !!j.stop?.('cancelled');
    return { id: j.id, changed: toggle(j, false) || stopped, state: j.state };
  }

  async function reset(shutdown = false) {
    closing = true;
    activation = undefined;
    generation++;
    notices.reset();
    pending.clear();
    retained.clear();
    records.clear();
    if (shutdown) releasePanel();
    const work = [...processes];
    for (const j of work) { j.wake = 'off'; j.stop?.('cancelled'); }
    changed();
    if (work.length) {
      const { promise, resolve } = latch();
      const timer = setTimeout(resolve, 1500);
      await Promise.race([Promise.all(work.map(j => j.done)), promise]);
      clearTimeout(timer);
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
      if (id !== owner) return;
      offDispose?.();
      offDispose = undefined;
      ctx = undefined;
      void reset(true);
    });
    if (!child && c.mode === 'tui' && c.hasUI && !panel) {
      const layout = await loadActivity();
      if (ctx !== c) return;
      panel = roster(pi, c.ui, layout);
    }
    changed();
  });
  pi.on('session_tree', () => reset());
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
  return { start, retry: notices.retry, watch, read, readTool, list, cancel, snapshot, card,
    inspectItem: records.get.bind(records), inspectAll: () => ({ ...warning(), items: [...records.values()] }) };
}
module.exports = { controller };
