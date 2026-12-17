"use strict";
const { randomUUID } = require("node:crypto");
const { AsyncLocalStorage } = require("node:async_hooks");
const { DEFAULT_MAX_BYTES, registerSessionResourceCleanup, loadActivity } = require("./host.cjs");
const { CHANGED, REQUEST } = require("./status.cjs");
const { roster } = require("./roster.cjs");
const { delivery } = require("./notices.cjs");
const { readOutput, headOf, fileFields } = require("./output.cjs");
const { outputFiles } = require("./files.cjs");
const { later, cancel: cancelTimer } = require("./timer.cjs");
const { run } = require("./run.cjs");
const { sampleValue, project, changed: changeFrom } = require("./sample.cjs");

/** @import { ExtensionAPI, ExtensionContext, ExtensionToolContext } from "@earendil-works/pi-coding-agent" */
/** @import { Bridge } from "../agents/types.ts" */
/** @import { Artifact, Job, Watch, Item, StatusRequest, BackgroundStatusV1 } from "./types.ts" */
/** @import { Params } from "./index.cjs" */

/** @param {Item} x */
function metadata(x) {
  return {
    id: x.id, kind: x.kind, state: x.state, startedAt: x.startedAt,
    ...(x.endedAt !== undefined ? { endedAt: x.endedAt } : {}),
    ...(x.kind === "watch" ? {
      noticeState: x.state,
      ...(x.outcome ? { outcome: x.outcome } : {}),
      ...(x.jobId ? { linkedJobId: x.jobId } : {}),
    } : {}),
  };
}
/** @param {Item} x */
const live = x => x.kind === "job" ? x.state !== "finished" : x.state === "waiting" || x.state === "ready";
/** @param {string} message @returns {never} */
function fail(message) { throw Error(message); }
/** @returns {PromiseWithResolvers<void>} */
const latch = () => Promise.withResolvers();

/** @param {ExtensionAPI} pi @param {Parameters<typeof delivery>[5]} [showIdle] */
function controller(pi, showIdle) {
  // Block recursive control from a tool inspection, not independent calls from the parent.
  /** @type {AsyncLocalStorage<boolean>} */ const inspection = new AsyncLocalStorage();
  function externalControl() {
    if (inspection.getStore()) fail("invalid: recursive background control");
  }
  /** @type {Map<string, Item>} */ const records = new Map();
  /** @type {Set<Job>} */ const jobs = new Set();
  /** @type {Set<Watch>} */ const scheduledChecks = new Set();
  /** @type {(() => void)[]} */ const queuedProjects = [];
  /** @type {string} */ let sessionId;
  /** @type {ExtensionContext | undefined} */ let ctx;
  /** @type {BackgroundStatusV1 | undefined} */ let cache;
  /** @type {Parameters<ExtensionAPI["sendMessage"]>[0] | undefined} */ let activation;
  /** @type {PromiseWithResolvers<void> | undefined} */ let waiter;
  const files = outputFiles();
  /** @type {ReturnType<typeof roster> | undefined} */ let panel;
  let generation = randomUUID(), revision = 0, sequence = 0;
  let samples = 0, projectors = 0, physicalJobs = 0;
  let dirty = false, scheduled = false, closing = false, uncertain = false;
  let child = false, running = false;

  const all = () => [...records.values()];
  const activeWatches = () => all().filter(/** @returns {x is Watch} */ x => x.kind === "watch" && live(x));
  const ready = () => all().filter(/** @returns {x is Watch} */ x => x.state === "ready")
    .sort((a, b) => a.sequence - b.sequence);

  // A child session outlives its tracked run. Hand idle activations to the runner
  // instead of Pi's sendMessage, so even a prepared wake dies on stop.
  pi.events.on("pi-background:child:v1", data => {
    const { attach } = /** @type {{ attach: (bridge: Bridge) => void }} */ (data);
    if (child || ctx || typeof attach !== "function") return;
    child = true;
    attach({
      open() { running = true; },
      poll() {
        if (!running) return;
        const error = ready().find(w => w.deliveryError)?.deliveryError;
        if (error) throw Error(error);
        if (activation) {
          const message = activation;
          activation = undefined;
          return { message };
        }
        // A watch requests another turn. A job alone does not.
        if (!activeWatches().length) return;
        // A steer or nested result can win the race. Retire the old wait first.
        waiter?.resolve();
        waiter = latch();
        return { changed: waiter.promise };
      },
      close() {
        if (!running) return;
        running = false;
        generation = randomUUID();
        activation = undefined;
        notices.reset();
        for (const w of activeWatches()) {
          w.state = "cancelled";
          w.endedAt = Date.now();
          stopWait(w);
        }
        for (const j of jobs) j.stop?.("cancelled");
        prune("watch");
        changed();
      },
    });
  });

  /** @returns {BackgroundStatusV1} */
  function snapshot() {
    if (cache && !dirty) return cache;
    const js = [], ws = [];
    let waitingWatches = 0;
    for (const x of records.values()) {
      if (!live(x)) continue;
      if (x.kind === "job") js.push(x);
      else {
        ws.push(x);
        if (x.state === "waiting") waitingWatches++;
      }
    }
    const counts = Object.freeze({
      runningJobs: js.length, waitingWatches, readyNotices: ws.length - waitingWatches,
      inFlightSamples: samples, pendingCleanup: Math.max(0, physicalJobs - js.length),
    });
    dirty = false;
    return cache = Object.freeze({
      version: 1, sessionId, generation, revision, counts,
      ...(panel && (js.length || ws.length) ? { rosterVisible: /** @type {const} */ (true) } : {}),
      // A queued activation is still work even if its notices were cancelled.
      quiescence: uncertain || closing ? "unknown"
        : Object.values(counts).some(Boolean) || notices.pending() ? "busy" : "idle",
      items: Object.freeze([...js, ...ws].map(x => Object.freeze(metadata(x)))),
    });
  }
  // A disappearing terminal must not cancel processes or invalidate readable handles.
  /** @param {BackgroundStatusV1['items']} items */
  function display(items) {
    if (!panel) return;
    try { panel.update(items); }
    catch {
      const failed = panel;
      panel = undefined;
      dirty = true;
      try { failed.update([]); } catch { /* The host may already have disposed the UI. */ }
      failed.release();
    }
  }
  function changed() {
    dirty = true;
    // Don't re-arm the runner's child/steer race on unrelated job progress.
    if (waiter && (activation || !activeWatches().length || ready().some(w => w.deliveryError))) {
      waiter.resolve();
      waiter = undefined;
    }
    if (scheduled) return;
    revision++;
    scheduled = true;
    queueMicrotask(() => {
      scheduled = false;
      if (!ctx) return;
      try {
        const status = snapshot();
        if (!status.counts.readyNotices) notices.unwatch(!!status.counts.waitingWatches);
        display(status.items);
        pi.events.emit(CHANGED, dirty ? snapshot() : status);
      } catch {
        ctx = undefined;
        void reset(true);
      }
    });
  }
  pi.events.on(REQUEST, data => {
    const r = /** @type {StatusRequest | undefined} */ (data);
    if (ctx && r?.sessionId === sessionId && typeof r.respond === "function") r.respond(snapshot());
  });

  /** @param {string} id */
  const get = id => records.get(id) ?? fail("unknown_handle: unknown or expired handle");
  /** @param {Item} x */
  function add(x) {
    records.set(x.id, x);
    changed();
  }
  /** @param {string} source @param {string} [label] */
  function addWatch(source, label) {
    /** @type {Watch} */
    const w = {
      kind: "watch", id: "watch_" + randomUUID(), label, source,
      state: "waiting", startedAt: Date.now(), sequence: 0,
    };
    // Pi snapshots handlers before dispatch. A watch can finish while an earlier
    // settlement handler is waiting, so register before readiness.
    notices.watch();
    add(w);
    return w;
  }
  /** @param {Item["kind"]} kind */
  function prune(kind) {
    // Finished records stay readable for a while, along with their output files.
    const done = all()
      .filter(/** @returns {x is Item & { endedAt: number }} */ x => x.kind === kind && x.endedAt !== undefined)
      .sort((a, b) => a.endedAt - b.endedAt);
    const keep = kind === "watch" ? 1024 : 128;
    for (const x of done.slice(0, Math.max(0, done.length - keep))) {
      records.delete(x.id);
      if (x.kind === "watch") files.remove(x.file);
      // The last record naming a job's output owns its removal.
      const file = x.kind === "job" ? x.file : x.jobFile;
      const id = x.kind === "job" ? x.id : x.jobId;
      if (file && id && !records.has(id) && !all().some(w => w.kind === "watch" && w.jobId === id))
        files.remove(file);
    }
  }
  /** @param {Watch} w */
  function take(w) {
    const job = w.jobId ? records.get(w.jobId) : undefined;
    // A watch that gave up leaves the job open to a new watch.
    if (job?.kind === "job") job.answered ||= !w.unanswered;
    w.state = "submitted";
    w.endedAt = Date.now();
    prune("watch");
    changed();
  }
  const notices = delivery({
    on: pi.on.bind(pi),
    sendMessage(message, options) {
      if (!child) return pi.sendMessage(message, options);
      if (running) {
        activation = message;
        changed();
      }
    },
  }, () => ctx, ready, take, changed, showIdle);

  /** @param {Watch} w */
  function stopWait(w) {
    cancelTimer(w.timer);
    cancelTimer(w.deadline);
    w.params?.ctrl.abort();
    scheduledChecks.delete(w);
    w.params = undefined;
  }
  /** @param {Watch} w @param {Watch["outcome"]} outcome @param {string} [evidence] */
  async function finish(w, outcome, evidence = "") {
    if (records.get(w.id) !== w || w.state !== "waiting" || w.saving) return;
    stopWait(w);
    // A single JSON line can double in size on delivery. Measure escaped text.
    const h = headOf(evidence);
    if (h.truncated || Buffer.byteLength(JSON.stringify(evidence)) > DEFAULT_MAX_BYTES - 4096) {
      /** @type {Artifact} */ const artifact = { id: w.id };
      w.saving = true;
      await files.save(artifact, evidence);
      w.saving = false;
      if (records.get(w.id) !== w || w.state !== "waiting") {
        files.remove(artifact.file);
        return;
      }
      Object.assign(w, artifact);
    }
    // Job exits already contain a bounded tail. Keep that JSON intact for notices.
    w.evidence = w.jobId ? evidence : h.content;
    w.truncated = h.truncated;
    w.durationMs ??= Date.now() - w.startedAt;
    w.outcome = outcome;
    w.state = "ready";
    w.sequence = ++sequence;
    notices.notify();
    changed();
  }
  /** @param {Watch} w @param {Job} j */
  function finishLink(w, j) {
    w.jobFile = j.file;
    if (w.state !== "waiting" || w.saving) return;
    w.durationMs = (j.endedAt ?? Date.now()) - j.startedAt;
    const latest = readOutput(j);
    finish(w, j.reason, JSON.stringify({
      jobId: j.id, exitCode: j.exitCode, signal: j.signal, reason: j.reason, error: j.error,
      output: latest.output, ...(latest.truncated ? { truncated: true } : {}),
      ...fileFields(j, "output"), outputIncomplete: j.incomplete,
    }));
  }
  /** @param {Job} j */
  function linked(j) {
    const w = j.link ? records.get(j.link) : undefined;
    return w?.kind === "watch" ? w : undefined;
  }
  /** @param {Job} j @param {Params<"watch">} p */
  function link(j, p) {
    if (j.link) {
      const w = linked(j);
      if (!w && j.answered) fail("unknown_handle: previous completion watch expired");
      // A delivered watch deadline leaves the job unanswered. A job's own timeout is its answer.
      const replaceable = w?.unanswered && w.state === "submitted";
      if (w && w.state !== "cancelled" && !replaceable) return w;
    }
    const w = addWatch("job", p.label ?? j.label);
    w.jobId = j.id;
    // Set now: a cancelled or replaced watch still has to keep the job's file alive.
    w.jobFile = j.file;
    j.link = w.id;
    deadline(w, p.timeoutSeconds);
    if (j.state === "finished") finishLink(w, j);
    return w;
  }
  /** @param {Watch} w @param {number} [seconds] */
  function deadline(w, seconds) {
    if (!seconds) return;
    w.deadlineAt = w.startedAt + seconds * 1000;
    w.deadline = later(() => {
      if (w.state === "waiting") w.unanswered = true;
      finish(w, "timeout");
    }, seconds * 1000);
  }

  function drain() {
    for (const w of scheduledChecks) {
      if (samples >= 16) break;
      scheduledChecks.delete(w);
      samples++;
      dirty = true; // Fresh requests see physical occupancy without repainting a waiting watch.
      void sample(w).finally(() => {
        samples--;
        dirty = true;
        if (!samples && !cache?.counts.waitingWatches) changed();
        drain();
      });
    }
  }
  /** @param {() => Promise<string>} fn @returns {Promise<string>} */
  function projectSlot(fn) {
    return new Promise((resolve, reject) => {
      const go = () => {
        projectors++;
        Promise.resolve().then(fn).then(resolve, reject).finally(() => {
          projectors--;
          queuedProjects.shift()?.();
        });
      };
      if (projectors >= 8) queuedProjects.push(go);
      else go();
    });
  }
  /** @param {Watch} w */
  async function sample(w) {
    if (w.state !== "waiting" || !w.params || w.interval === undefined) return;
    const { args, filter, toolCtx, ctrl } = w.params;
    const { signal } = ctrl;
    try {
      const { result, isError } = await inspection.run(true, () => toolCtx.executeTool(w.source, args, { signal }));
      if (signal.aborted) return;
      const value = sampleValue(result, isError);
      if (isError) return finish(w, "tool_error", typeof value === "string" ? value : JSON.stringify(value));
      /** @type {string | undefined} */ let hit;
      if (filter !== undefined) hit = await projectSlot(() => project(filter, value, signal));
      else if (w.params.baseline === undefined) w.params.baseline = JSON.stringify(value);
      else hit = changeFrom(value, w.params.baseline);
      if (signal.aborted) return;
      if (hit) return finish(w, "match", hit);
      queue(w, w.interval * 1000);
    } catch (e) {
      if (signal.aborted) return;
      const message = e && typeof e === "object" && "message" in e ? e.message : undefined;
      finish(w, "check_error", String(message ?? e));
    }
  }
  /** @param {Watch} w @param {number} ms */
  function queue(w, ms) {
    w.timer = later(() => {
      if (w.state !== "waiting") return;
      scheduledChecks.add(w);
      drain();
    }, ms);
  }

  /** @param {ExtensionContext} c */
  function assertOwner(c) {
    if (closing || !ctx || (child && !running) || c.sessionManager.getSessionId() !== sessionId)
      fail("unavailable: inactive session");
  }
  /** @param {Params<"run">} p @param {ExtensionContext} c @param {AbortSignal} [signal] */
  async function start(p, c, signal) {
    externalControl();
    const gen = generation;
    await Promise.resolve(); // Let cancellation or a child close invalidate a concurrent start.
    signal?.throwIfAborted();
    assertOwner(c);
    if (gen !== generation) fail("unavailable: session changed");
    if (process.platform === "win32" || !p.command.trim())
      fail("invalid: requires POSIX and a non-empty command");
    const { promise, resolve } = latch();
    /** @type {Job} */
    const j = {
      kind: "job", id: "job_" + randomUUID(), label: p.label,
      state: "starting", startedAt: Date.now(), done: promise,
      tail: Buffer.alloc(0), bytes: 0, incomplete: false,
    };
    if (p.timeoutSeconds) j.deadlineAt = j.startedAt + p.timeoutSeconds * 1000;
    add(j);
    const w = p.wakeOnExit ? link(j, {}) : null;
    physicalJobs++;
    jobs.add(j);
    function done() {
      physicalJobs--;
      jobs.delete(j);
      resolve();
      j.readers?.forEach(wake => wake());
      if (j.reason === "cleanup_error") uncertain = true;
      if (records.has(j.id)) {
        const watch = linked(j);
        if (watch) finishLink(watch, j);
        prune("job");
      }
      changed();
    }
    try {
      run(j, p.command, c.cwd, p.timeoutSeconds, changed, done, files.stream(j));
    } catch (e) {
      j.state = "finished";
      j.reason = "start_error";
      j.error = e && typeof e === "object" && "code" in e && typeof e.code === "string" ? e.code : "spawn failed";
      j.endedAt = Date.now();
      done();
    }
    return { id: j.id, ...(w ? { watchId: w.id } : {}) };
  }
  /** @param {Params<"watch">} p @param {ExtensionToolContext} c */
  async function watch(p, c) {
    externalControl();
    assertOwner(c);
    // Direct callers can bypass Pi's strict schema. Never turn an old request into an exit watch.
    if (Object.hasOwn(p, "intent")) fail("invalid: unsupported intent");
    if (p.jobId !== undefined) {
      if (p.tool !== undefined || p.args !== undefined || p.filter !== undefined || p.intervalSeconds !== undefined)
        fail("invalid: choose jobId or tool and args");
      const j = get(p.jobId);
      if (j.kind !== "job") fail("invalid: expected job");
      return { id: link(j, p).id };
    }
    if (!p.tool || !p.args) fail("invalid: choose jobId or tool and args");
    const names = c.tools.map(t => t.name);
    const matches = names.includes(p.tool) ? [p.tool]
      : names.filter(n => n.replace(/^[0-9]|[^a-zA-Z0-9_$]/gu, "_") === p.tool);
    if (matches.length !== 1 || ["job_run", "job_watch", "job_cancel"].includes(matches[0]))
      fail("invalid: ambiguous, recursive or unavailable source");
    if (matches[0] === "job_read") {
      if (p.args.waitSeconds !== undefined) fail("invalid: tool watches cannot use waitSeconds");
      if (p.args.view === "new") fail("invalid: tool watches cannot use view:new");
    }
    const w = addWatch(matches[0], p.label);
    w.interval = p.intervalSeconds ?? 60;
    w.params = { args: p.args, filter: p.filter, ctrl: new AbortController(), toolCtx: c };
    deadline(w, p.timeoutSeconds);
    queue(w, 0);
    return { id: w.id };
  }

  /** @param {Params<"read">} p @param {number} seconds @param {AbortSignal} [signal] */
  async function waitAndRead(p, seconds, signal) {
    const j = get(p.id);
    if (j.kind !== "job") fail("invalid: waitSeconds only applies to jobs");
    if (!live(j)) return read(p);
    const { promise, resolve } = latch();
    const onAbort = () => resolve();
    (j.readers ??= new Set()).add(resolve);
    const timer = later(resolve, seconds * 1000);
    signal?.addEventListener("abort", onAbort);
    try { await promise; }
    finally {
      cancelTimer(timer);
      signal?.removeEventListener("abort", onAbort);
      j.readers.delete(resolve);
    }
    signal?.throwIfAborted();
    return read(p);
  }
  /** @param {Params<"read">} p */
  function read(p) {
    const x = get(p.id);
    if (p.view === "status") {
      const { id, kind, state, startedAt, endedAt } = x;
      const status = { id, kind, state, startedAt, ...(endedAt !== undefined ? { endedAt } : {}) };
      if (x.kind === "watch") return { ...status, ...(x.outcome ? { outcome: x.outcome } : {}) };
      return {
        ...status, bytes: x.bytes,
        ...(x.reason ? { reason: x.reason } : {}),
        ...(x.exitCode != null ? { exitCode: x.exitCode } : {}),
        ...(x.signal ? { signal: x.signal } : {}),
        ...(x.error ? { error: x.error } : {}),
      };
    }
    const base = { ...metadata(x), label: x.label };
    if (x.kind === "job") {
      // Resolve and advance only after any wait, at the last complete UTF-8 byte.
      const output = readOutput(x, p.view === "new" ? x.newCursor ?? 0 : p.cursor);
      if (p.view === "new") x.newCursor = output.cursor;
      return {
        ...base, ...output, watchId: linked(x)?.id,
        exitCode: x.exitCode ?? null, signal: x.signal ?? null, reason: x.reason, error: x.error,
        ...(x.endedAt !== undefined ? { durationMs: x.endedAt - x.startedAt } : {}),
      };
    }
    if (p.view === "new") fail("invalid: view:new only applies to jobs");
    if (p.cursor !== undefined) fail("invalid: cursor only applies to jobs");
    return {
      ...base, source: x.source, noticeState: x.state, outcome: x.outcome,
      intervalSeconds: x.interval, deadlineAt: x.deadlineAt, evidence: x.evidence ?? "",
      ...(x.truncated ? { truncated: true } : {}), ...fileFields(x, "evidence"),
      ...(x.deliveryError ? { error: x.deliveryError } : {}),
    };
  }
  /** @typedef {ReturnType<typeof read>} Result */
  /** @overload @param {Params<"read"> & {waitSeconds?: undefined}} p @returns {Result} */
  /** @overload @param {Params<"read">} p @param {ExtensionToolContext} [ctx] @param {AbortSignal} [signal] @returns {Result | Promise<Result>} */
  /** @param {Params<"read">} p @param {ExtensionToolContext} [_] @param {AbortSignal} [signal] */
  function readResult(p, _, signal) {
    if (p.waitSeconds !== undefined || p.view === "new") {
      externalControl();
      signal?.throwIfAborted();
    }
    if (p.view !== undefined) {
      if (p.view !== "status" && p.view !== "new") fail("invalid: unsupported view");
      if (p.cursor !== undefined) fail("invalid: choose view or cursor");
    }
    return p.waitSeconds === undefined ? read(p) : waitAndRead(p, p.waitSeconds, signal);
  }
  const warning = () => uncertain ? { warning: "Process group cleanup could not be confirmed; inspect the host before a manual reload." } : {};
  /** @param {Params<"list">} p */
  function list({ kind, includeFinished, after }) {
    const rows = all();
    return {
      ...warning(),
      items: (after ? rows.slice(rows.indexOf(get(after)) + 1) : rows)
        .filter(x => (!kind || x.kind === kind) && (includeFinished || live(x)))
        .map(x => ({ ...metadata(x), label: x.label })),
    };
  }
  /** @param {Params<"cancel">} p */
  function cancel(p) {
    externalControl();
    const x = get(p.id);
    let did = x.kind === "job" && x.state !== "finished" && !!x.stop?.("cancelled");
    // Even a finished job can have an unsent wake. Cancelling the job suppresses it too.
    const w = x.kind === "watch" ? x : linked(x);
    if (w && live(w) && !w.proposed) {
      stopWait(w);
      w.state = "cancelled";
      w.endedAt = Date.now();
      did = true;
      prune("watch");
    }
    changed();
    return { id: x.id, kind: x.kind, changed: did, state: x.state };
  }

  /** @param {boolean} shutdown */
  async function reset(shutdown) {
    closing = true;
    activation = undefined;
    generation = randomUUID();
    notices.reset();
    for (const x of records.values()) if (x.kind === "watch") stopWait(x);
    records.clear();
    display([]);
    if (shutdown) { panel?.release(); panel = undefined; }
    const work = [...jobs];
    for (const j of work) j.stop?.("cancelled");
    changed();
    if (work.length) {
      const { promise, resolve } = latch();
      const timer = setTimeout(resolve, 1500);
      await Promise.race([Promise.all(work.map(j => j.done)), promise]);
      clearTimeout(timer);
    }
    // The handles are gone, so their output files are too. Late writers ignore removal.
    files.clear();
    closing = shutdown;
    dirty = true;
    if (ctx) pi.events.emit(CHANGED, snapshot());
    if (shutdown) ctx = undefined;
  }
  // SDK hosts can dispose a session without emitting session_shutdown.
  /** @type {(() => void) | undefined} */ let offDispose;
  pi.on("session_start", async (_, c) => {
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
      panel = roster(pi, c.ui, records, layout);
    }
    changed();
  });
  pi.on("session_tree", () => reset(false));
  pi.on("session_shutdown", () => {
    offDispose?.();
    offDispose = undefined;
    return reset(true);
  });
  /** @param {string} id */
  function card(id) {
    const x = records.get(id);
    if (!x) return;
    // Only copy presentation metadata; never retain a process or poll arguments in a card.
    const w = x.kind === "watch" ? x : linked(x);
    return { label: x.label, state: x.state, deadlineAt: x.deadlineAt, interval: w?.interval,
      wake: w?.state, watchDeadline: w?.deadlineAt, watchTimeout: w?.outcome === "timeout" ? !!w.unanswered : undefined };
  }
  // Local to the inspector. Never publish private records on the status bus.
  /** @param {string} id */
  const inspectItem = id => records.get(id);
  const inspectAll = () => ({ ...warning(), items: all() });
  return { start, retry: notices.retry, watch, read: readResult, cancel, snapshot, list, card, inspectItem, inspectAll };
}

exports.controller = controller;
