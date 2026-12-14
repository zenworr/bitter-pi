import { randomUUID } from "node:crypto";
import { AsyncLocalStorage } from "node:async_hooks";
import { registerSessionResourceCleanup } from "@earendil-works/pi-ai";
import { CHANGED, REQUEST } from "./status.mjs";
import { delivery } from "./notices.ts";
import { readOutput, headOf, fileFields, DEFAULT_MAX_BYTES } from "./output.ts";
import { outputFiles } from "./files.ts";
import { later, cancel as cancelTimer } from "./timer.ts";
const metadata = (x) => ({
  id: x.id,
  kind: x.kind,
  state: x.state,
  startedAt: x.startedAt,
  ...(x.endedAt !== undefined ? { endedAt: x.endedAt } : {}),
  ...(x.kind === "watch"
    ? { noticeState: x.state, ...(x.outcome ? { outcome: x.outcome } : {}) }
    : {}),
  ...(x.jobId ? { linkedJobId: x.jobId } : {}),
});
const live = (x) =>
  x.kind === "job"
    ? x.state !== "finished"
    : ["waiting", "ready"].includes(x.state);
const fail = (s) => {
  throw Error(s);
};
export function controller(pi) {
  // Prevent a watch inspection (including nested tool composition) from managing its own scheduler. Other parent calls remain independent.
  const inspection = new AsyncLocalStorage();
  function externalControl() {
    if (inspection.getStore()) fail("invalid: recursive background control");
  }
  let records = new Map(),
    sessionId,
    ctx,
    generation = randomUUID(),
    revision = 0,
    dirty = false,
    scheduled = false,
    cache,
    samples = 0,
    projectors = 0,
    physicalJobs = 0,
    uncertain = false;
  let scheduledChecks = [],
    queuedProjects = [],
    closing = false;
  // A subagent's session outlives its tracked run (for explicit resume).
  // In that session only, hand idle activations to the run instead of Pi's
  // fire-and-forget sendMessage: even an already prepared wake dies on stop.
  let child = false,
    running = false,
    activation,
    waiter;
  pi.events.on("pi-background:child:v1", ({ attach }) => {
    if (child || ctx || typeof attach !== "function") return;
    child = true;
    attach({
      open() {
        running = true;
      },
      poll() {
        if (!running) return;
        const error = ready().find((w) => w.deliveryError)?.deliveryError;
        if (error) throw Error(error);
        if (activation) {
          const message = activation;
          activation = undefined;
          return { message };
        }
        // A watch requests another turn. A job alone does not.
        if (!active("watch").length) return;
        // One drain per child. A steer or nested result can win the race;
        // retire its old wait before installing the next one.
        waiter?.resolve();
        waiter = Promise.withResolvers();
        return { changed: waiter.promise };
      },
      close() {
        if (!running) return;
        running = false;
        generation = randomUUID();
        activation = undefined;
        notices.reset();
        for (const w of active("watch")) {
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
  const jobs = new Set();
  const files = outputFiles();
  const all = () => [...records.values()];
  const active = (k) => all().filter((x) => x.kind === k && live(x));
  const ready = () =>
    all()
      .filter((x) => x.state === "ready")
      .sort((a, b) => a.sequence - b.sequence);
  let sequence = 0;
  function snapshot() {
    if (cache && !dirty) return cache;
    const js = active("job"),
      ws = active("watch"),
      pendingCleanup = Math.max(0, physicalJobs - js.length);
    const counts = Object.freeze({
      runningJobs: js.length,
      waitingWatches: ws.filter((w) => w.state === "waiting").length,
      readyNotices: ws.filter((w) => w.state === "ready").length,
      inFlightSamples: samples,
      pendingCleanup,
    });
    dirty = false;
    return (cache = Object.freeze({
      version: 1,
      sessionId,
      generation,
      revision,
      counts,
      // A queued activation is still work even if its notices were cancelled.
      quiescence:
        uncertain || closing
          ? "unknown"
          : Object.values(counts).some(Boolean) || notices.pending()
            ? "busy"
            : "idle",
      items: Object.freeze(
        [...js, ...ws].map((x) => Object.freeze(metadata(x))),
      ),
    }));
  }
  function changed() {
    dirty = true;
    // Do not repeatedly re-arm the runner's child/steer race on unrelated
    // job progress. Wake it only when poll() can return something new.
    if (
      waiter &&
      (activation || !active("watch").length || ready().some((w) => w.deliveryError))
    ) {
      waiter.resolve();
      waiter = undefined;
    }
    if (!scheduled) {
      revision++;
      scheduled = true;
      queueMicrotask(() => {
        scheduled = false;
        if (ctx) {
          try {
            pi.events.emit(CHANGED, snapshot());
          } catch {
            ctx = undefined;
            void reset(true);
          }
        }
      });
    }
  }
  pi.events.on(REQUEST, (r) => {
    if (ctx && r?.sessionId === sessionId && typeof r.respond === "function")
      r.respond(snapshot());
  });
  const get = (id) =>
    records.get(id) ?? fail("unknown_handle: unknown or expired handle");
  function add(kind, label) {
    const x = {
      kind,
      id: kind + "_" + randomUUID(),
      label,
      state: kind === "job" ? "starting" : "waiting",
      startedAt: Date.now(),
    };
    records.set(x.id, x);
    changed();
    return x;
  }
  function prune(kind) {
    // Finished records (and their output files) stay readable for a while.
    const done = all()
      .filter((x) => x.kind === kind && !live(x))
      .sort((a, b) => a.endedAt - b.endedAt);
    const keep = kind === "watch" ? 1024 : 128;
    for (const x of done.slice(0, Math.max(0, done.length - keep))) {
      records.delete(x.id);
      // A job's output file stays while its job or any watch record still names it; it goes with the last one.
      files.remove(x.kind === "watch" ? x.file : undefined);
      const jobFile = x.kind === "job" ? x.file : x.jobFile;
      const jobId = x.kind === "job" ? x.id : x.jobId;
      if (
        jobFile &&
        !records.has(jobId) &&
        !all().some((w) => w.jobId === jobId)
      )
        files.remove(jobFile);
    }
  }
  function take(w) {
    if (w.jobId && records.has(w.jobId))
      // Remember only delivered answers; a watch that gave up leaves the job open to a new watch.
      records.get(w.jobId).answered ||= !w.unanswered;
    w.state = "submitted";
    w.endedAt = Date.now();
    prune("watch");
    changed();
  }
  const notices = delivery(
    {
      on: (...args) => pi.on(...args),
      sendMessage(message, options) {
        if (!child) return pi.sendMessage(message, options);
        if (running) {
          activation = message;
          changed();
        }
      },
    },
    () => ctx,
    ready,
    take,
    changed,
  );
  function stopWait(w) {
    cancelTimer(w.timer);
    cancelTimer(w.deadline);
    w.ctrl?.abort();
    scheduledChecks = scheduledChecks.filter((f) => f.w !== w);
    w.params = undefined;
    w.toolCtx = undefined;
    w.manager = undefined;
  }
  async function finish(w, outcome, evidence = "") {
    if (!w || records.get(w.id) !== w || w.state !== "waiting" || w.saving) return;
    stopWait(w);
    // Measure escaped text: a single JSON line can double in size on delivery.
    const h = headOf(evidence);
    if (h.truncated || Buffer.byteLength(JSON.stringify(evidence)) > DEFAULT_MAX_BYTES - 4096) {
      const artifact = { id: w.id };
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
    w.evidence = w.jobId && !w.intent ? evidence : h.content;
    w.truncated = h.truncated;
    w.outcome = outcome;
    if (outcome === "finished") {
      w.state = outcome;
      w.endedAt = Date.now();
      prune("watch");
    } else {
      w.state = "ready";
      w.sequence = ++sequence;
      notices.notify();
    }
    changed();
  }
  function finishLink(w, j) {
    w.jobFile = j.file;
    if (w.state !== "waiting" || w.saving) return;
    const latest = readOutput(j);
    const evidence = JSON.stringify({
      jobId: j.id,
      exitCode: j.exitCode,
      signal: j.signal,
      reason: j.reason,
      error: j.error,
      output: latest.output,
      ...(latest.truncated ? { truncated: true } : {}),
      ...fileFields(j, "output"),
      outputIncomplete: j.incomplete,
    });
    if (w.manager) {
      w.manager.evidence = evidence;
      queue(w, 0);
    } else finish(w, j.reason, evidence);
  }
  function link(j, p, managed) {
    if (j.link) {
      const w = records.get(j.link);
      if (!w && j.answered)
        fail("unknown_handle: previous completion watch expired");
      // A watch that gave up without the job's answer (blocked, watch deadline) can be replaced once its wake
      // was delivered; that is the recovery the blocked wake suggests. A job's own timeout is its answer. Other
      // watches are reused, which keeps retries idempotent and keeps cancel(job) reaching the live link.
      const replaceable = w?.unanswered && w.state === "submitted";
      if (w && w.state !== "cancelled" && !replaceable) {
        if ((w.intent ?? "") !== (p.intent ?? ""))
          fail("conflict: job already has a different completion watch");
        return w;
      }
    }
    const w = add("watch", p.label);
    w.jobId = j.id;
    // Set now, not at exit: a cancelled or replaced watch still has to keep the job's file alive.
    w.jobFile = j.file;
    w.source = "job";
    if (managed) Object.assign(w, managed);
    j.link = w.id;
    deadline(w, p.timeoutSeconds);
    if (j.state === "finished") finishLink(w, j);
    return w;
  }
  function deadline(w, s) {
    if (!s) return;
    w.deadlineAt = w.startedAt + s * 1000;
    w.deadline = later(() => {
      if (w.state === "waiting") w.unanswered = true;
      if (w.manager) blocked(w, "Watch deadline reached");
      else finish(w, "timeout");
    }, s * 1000);
  }
  function drain() {
    while (samples < 16 && scheduledChecks.length) {
      const f = scheduledChecks.shift();
      samples++;
      dirty = true; // Fresh requests see physical occupancy; do not repaint a waiting watch.
      void f().finally(() => {
        samples--;
        dirty = true;
        // Publish the last occupied slot draining, not every unchanged poll.
        if (!samples && !cache?.counts.waitingWatches) changed();
        drain();
      });
    }
  }
  function projectSlot(fn) {
    return new Promise((ok, no) => {
      const go = () => {
        projectors++;
        Promise.resolve()
          .then(fn)
          .then(ok, no)
          .finally(() => {
            projectors--;
            queuedProjects.shift()?.();
          });
      };
      if (projectors >= 8) queuedProjects.push(go);
      else go();
    });
  }
  // Preserve the goal, observation and failing probe, never the private baseline.
  function blocked(w, reason, inspection) {
    w.unanswered = true;
    const m = w.manager;
    const evidence = JSON.stringify({
      reason: typeof reason === "string" ? reason : JSON.stringify(reason),
      intent: w.intent,
      observation: m?.evidence ?? inspection,
      lastNote: m?.note,
      lastProbe: m?.probe,
      jobId: w.jobId,
    });
    return finish(w, "blocked", evidence);
  }
  async function manage(w) {
    const m = w.manager,
      signal = w.ctrl.signal;
    // Report the stall even if a nested tool ignores abort. Its physical slot stays occupied until it returns.
    // Only a hung provider or tool trips this; a working evaluation finishes far sooner.
    const guard = setTimeout(
      () => blocked(w, "Manager evaluation timed out after 30 minutes"),
      30 * 60 * 1000,
    ).unref();
    try {
      const { evaluate } = await import("./manager.ts");
      signal.throwIfAborted();
      const d = await inspection.run(true, () =>
        evaluate({
          c: w.toolCtx,
          selected: m.selected,
          intent: w.intent,
          evidence: m.evidence,
          note: m.note,
          signal,
          usage: (r) => {
            if (!signal.aborted)
              pi.appendUsage?.({
                kind: "background_manager",
                provider: r.provider,
                model: r.model,
                usage: r.usage,
              });
          },
        }),
      );
      if (signal.aborted) return;
      if (d.action === "wake" || d.action === "finish")
        return finish(
          w,
          d.action === "wake" ? "escalated" : "finished",
          JSON.stringify({
            note: d.note,
            intent: w.intent,
            observation: m.evidence ?? d.inspection,
          }),
        );
      if (d.action !== "rearm") return blocked(w, d.note, d.inspection);
      m.note = d.note;
      m.evidence = undefined;
      if (d.tool) {
        // A validated nonmatch during inspection breaks the streak just like a scheduled poll.
        if (d.observedNonMatch) m.lastHit = undefined;
        w.params = { args: d.args, filter: d.filter, baseline: d.baseline };
        w.probe = d.tool;
        m.probe = { tool: d.tool, args: d.args, filter: d.filter };
      } else m.probe = undefined;
      queue(w, (d.afterSeconds ?? w.interval) * 1000);
    } catch (e) {
      if (!signal.aborted)
        blocked(w, `Manager evaluation failed: ${String(e?.message || e)}`);
    } finally {
      clearTimeout(guard);
    }
  }
  async function sample(w) {
    if (w.state !== "waiting") return;
    if (w.manager && !w.params) return manage(w);
    if (!w.params) return;
    const { args, filter } = w.params,
      signal = w.ctrl.signal;
    try {
      const inspect = () =>
        w.toolCtx.executeTool(w.probe ?? w.source, args, {
          signal,
        });
      const { result, isError } = await inspection.run(true, inspect);
      if (signal.aborted) return;
      const { sampleValue, project, changed: changeFrom } =
        await import("./sample.ts");
      signal.throwIfAborted();
      const value = sampleValue(result, isError);
      if (isError)
        return w.manager
          ? blocked(w, value)
          : finish(w, "tool_error", typeof value === "string" ? value : JSON.stringify(value));
      let hit;
      if (filter !== undefined)
        hit = await projectSlot(() => project(filter, value, signal));
      else if (w.params.baseline === undefined)
        w.params.baseline = JSON.stringify(value);
      else hit = changeFrom(value, w.params.baseline);
      if (signal.aborted) return;
      if (hit && w.manager) {
        // A broad predicate may remain true for hours. Don't buy another evaluation for the same observation
        // of the same probe. The filter is part of the identity: a new predicate is a new question.
        const signature = JSON.stringify([w.probe, args, filter, hit]);
        if (w.manager.lastHit === signature) {
          queue(w, w.interval * 1000);
          return;
        }
        w.manager.lastHit = signature;
        w.manager.evidence = hit;
        w.params = undefined;
        await manage(w);
      } else if (hit) return finish(w, "match", hit);
      else {
        if (w.manager) w.manager.lastHit = undefined;
        queue(w, w.interval * 1000);
      }
    } catch (e) {
      if (!signal.aborted)
        w.manager
          ? blocked(w, `Probe failed: ${String(e?.message ?? e)}`)
          : finish(w, "check_error", String(e?.message ?? e));
    }
  }
  function queue(w, ms) {
    w.timer = later(() => {
      if (w.state === "waiting") {
        scheduledChecks.push(Object.assign(() => sample(w), { w }));
        drain();
      }
    }, ms);
  }
  function assertOwner(c) {
    if (
      closing ||
      !ctx ||
      (child && !running) ||
      c.sessionManager.getSessionId() !== sessionId
    )
      fail("unavailable: inactive session");
  }
  async function start(p, c, signal) {
    externalControl();
    const gen = generation;
    const { run } = await import("./run.ts");
    signal?.throwIfAborted();
    assertOwner(c);
    if (gen !== generation) fail("unavailable: session changed");
    if (process.platform === "win32" || !p.command.trim())
      fail("invalid: requires POSIX and a non-empty command");
    const j = add("job", p.label);
    Object.assign(j, { tail: Buffer.alloc(0), bytes: 0, incomplete: false });
    const w = p.wakeOnExit ? link(j, {}) : null;
    physicalJobs++;
    jobs.add(j);
    j.done = new Promise((resolve) => {
      j.resolve = resolve;
    });
    function done() {
      physicalJobs--;
      jobs.delete(j);
      j.resolve();
      if (j.reason === "cleanup_error") uncertain = true;
      if (records.has(j.id)) {
        const watch = records.get(j.link);
        if (watch) finishLink(watch, j);
        prune("job");
      }
      changed();
    }
    try {
      run(
        j,
        p.command,
        c.cwd,
        p.timeoutSeconds,
        changed,
        done,
        files.stream(j),
      );
    } catch (e) {
      Object.assign(j, {
        state: "finished",
        reason: "start_error",
        error: e.code ?? "spawn failed",
        endedAt: Date.now(),
      });
      done();
    }
    return { id: j.id, ...(w ? { watchId: w.id } : {}) };
  }
  async function watch(p, c, signal) {
    externalControl();
    assertOwner(c);
    const gen = generation;
    let managed;
    if (p.intent !== undefined) {
      if (!p.intent.trim()) fail("invalid: intent must not be empty");
      const { selection } = await import("./manager.ts");
      managed = {
        intent: p.intent,
        manager: { selected: await selection(c) },
        ctrl: new AbortController(),
        toolCtx: c,
        interval: p.intervalSeconds ?? 60,
      };
      signal?.throwIfAborted();
      assertOwner(c);
      if (gen !== generation) fail("unavailable: session changed");
    }
    if (p.jobId) {
      const j = get(p.jobId);
      if (j.kind !== "job") fail("invalid: expected job");
      return { id: link(j, p, managed).id };
    }
    if (managed) {
      const w = Object.assign(add("watch", p.label), managed, {
        source: "manager",
      });
      deadline(w, p.timeoutSeconds);
      queue(w, 0);
      return { id: w.id };
    }
    const names = c.tools.map((t) => t.name);
    const alias = (n) => n.replace(/^[0-9]|[^a-zA-Z0-9_$]/gu, "_");
    let matches = names.includes(p.tool)
      ? [p.tool]
      : names.filter((n) => alias(n) === p.tool);
    if (matches.length !== 1 || ["background_run", "background_watch", "background_cancel"].includes(matches[0]))
      fail("invalid: ambiguous, recursive or unavailable source");
    const w = add("watch", p.label);
    Object.assign(w, {
      source: matches[0],
      params: { args: p.args, filter: p.filter },
      interval: p.intervalSeconds ?? 60,
      ctrl: new AbortController(),
      toolCtx: c,
    });
    deadline(w, p.timeoutSeconds);
    queue(w, 0);
    return { id: w.id };
  }
  function read(p) {
    const x = get(p.id),
      base = { ...metadata(x), label: x.label };
    if (x.kind === "job")
      return {
        ...base,
        ...readOutput(x, p.cursor),
        watchId: records.has(x.link) ? x.link : undefined,
        exitCode: x.exitCode ?? null,
        signal: x.signal ?? null,
        reason: x.reason,
        error: x.error,
        durationMs: (x.endedAt ?? Date.now()) - x.startedAt,
      };
    if (p.cursor !== undefined) fail("invalid: cursor only applies to jobs");
    return {
      ...base,
      source: x.source,
      noticeState: x.state,
      outcome: x.outcome,
      intervalSeconds: x.interval,
      deadlineAt: x.deadlineAt,
      evidence: x.evidence ?? "",
      ...(x.truncated ? { truncated: true } : {}),
      ...fileFields(x, "evidence"),
      ...(x.deliveryError ? { error: x.deliveryError } : {}),
    };
  }
  function cancel(p) {
    externalControl();
    const x = get(p.id);
    let did = false;
    if (x.kind === "watch" && live(x) && !x.proposed) {
      stopWait(x);
      x.state = "cancelled";
      x.endedAt = Date.now();
      did = true;
      prune("watch");
    } else if (x.kind === "job") {
      // A finished job can still have an unsent exit wake; cancelling the job suppresses it too.
      if (x.state !== "finished") did = !!x.stop?.("cancelled");
      if (records.has(x.link)) did = cancel({ id: x.link }).changed || did;
    }
    changed();
    return { id: x.id, kind: x.kind, changed: did, state: x.state };
  }
  async function reset(shutdown) {
    closing = true;
    activation = undefined;
    generation = randomUUID();
    notices.reset();
    for (const x of records.values()) if (x.kind === "watch") stopWait(x);
    records.clear();
    const work = [...jobs];
    for (const j of work) j.stop?.("cancelled");
    changed();
    if (work.length) {
      let timer;
      await Promise.race([
        Promise.all(work.map((j) => j.done)),
        new Promise((r) => (timer = setTimeout(r, 1500))),
      ]);
      clearTimeout(timer);
    }
    // The handles are gone, so their output files are too. Any job still writing ignores the removal.
    files.clear();
    closing = shutdown;
    dirty = true;
    if (ctx) pi.events.emit(CHANGED, snapshot());
    if (shutdown) ctx = undefined;
  }
  // SDK hosts may dispose a session without emitting session_shutdown. Pi runs registered session
  // resource cleanups from AgentSession.dispose(), so jobs never outlive the session that owns them.
  let offDispose;
  pi.on("session_start", (_, c) => {
    ctx = c;
    sessionId = c.sessionManager.getSessionId();
    closing = false;
    offDispose?.();
    const owner = sessionId;
    offDispose = registerSessionResourceCleanup((id) => {
      if (id !== owner) return;
      offDispose?.();
      offDispose = undefined;
      ctx = undefined;
      void reset(true);
    });
    changed();
  });
  pi.on("session_tree", () => reset(false));
  pi.on("session_shutdown", () => {
    offDispose?.();
    offDispose = undefined;
    return reset(true);
  });
  return {
    start,
    retry: notices.retry,
    watch,
    read,
    cancel,
    snapshot,
    list: ({ kind, includeFinished, after }) => {
      const rows = all();
      return {
        ...(uncertain
          ? { warning: "Process group cleanup could not be confirmed; inspect the host before a manual reload." }
          : {}),
        items: (after ? rows.slice(rows.indexOf(get(after)) + 1) : rows)
          .filter((x) => (!kind || x.kind === kind) && (includeFinished || live(x)))
          .map((x) => ({ ...metadata(x), label: x.label })),
      };
    },
  };
}
