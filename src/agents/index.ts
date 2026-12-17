import { isDeepStrictEqual } from 'node:util';
import { registerSessionResourceCleanup } from '@earendil-works/pi-ai';
import { type AgentBeforeSettleEvent, type ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { isChild, type Lineage, type ProgramAgents } from '../shared/children.ts';
import { registerWorkers } from '../shared/workers.ts';
import { Agents } from './agents.ts';
import { controls } from './controls.ts';
import { completion, noticeType } from './records.ts';
import { settings } from './profiles.ts';
import type { Job } from './types.ts';
import { registerNotices, ui } from './ui.ts';

export default function agents(pi: ExtensionAPI) {
  if (isChild()) return;
  const app = new Agents(pi);
  const { pending } = app;
  let offDispose: (() => void) | undefined;
  let offProgram: (() => void) | undefined;
  let offStatus: (() => void) | undefined, offTurn: (() => void) | undefined, offDrain: (() => void) | undefined;
  let wake: NodeJS.Timeout | undefined, cleanup: NodeJS.Timeout | undefined;
  let busy = false, closing = false;
  // Include children, but not another branch's runs with the same handle.
  const jobs = () => {
    const here: Job[] = [];
    for (const job of app.jobs.values()) if (app.records.here(job)) here.push(job);
    return here;
  };
  const panel = ui(pi, {
    settings: app.settings, list: jobs, withSaved: live => app.records.withSaved(live),
    profiles: () => app.reload(), detach: () => app.detach(),
    stop: id => app.stop(app.jobs.get(id)), steer: (id, message) => app.steer(app.jobs.get(id), message),
    launch(ctx, item, prompt) {
      app.spawn(ctx, { description: prompt.slice(0, 80), prompt,
        ...('status' in item ? { resume: item.id } : { subagent_type: item.name }) }, undefined, true);
    },
  });
  app.refresh = panel.refresh;
  const tools = controls(app);
  for (const tool of tools) pi.registerTool(tool);
  registerNotices(pi, noticeType);

  function take() {
    clearTimeout(wake); wake = undefined;
    const ready = [...pending].filter(j => !j.consumed && app.records.here(j) && app.records.onBranch(j.anchor));
    if (!ready.length) return;
    for (const j of ready) pending.delete(j);
    return completion(ready);
  }
  function flush() {
    const message = take();
    if (message) pi.sendMessage(message, { triggerTurn: true, deliverAs: 'steer' });
  }
  app.notify = () => {
    if (closing || busy || !pending.size || wake) return;
    wake = setTimeout(() => {
      wake = undefined;
      if (app.ctx?.isIdle()) flush();
      else app.notify();
    }, 200);
  };
  // Avoid Pi boundary projections altogether until an agent is actually dispatched.
  app.watch = job => {
    if (!job.owner) offTurn ??= pi.on('turn_end', event => {
      if (event.message.role !== 'assistant' || !['aborted', 'error'].includes(event.message.stopReason)) flush();
    });
    cleanup ??= setInterval(() => {
      const size = app.jobs.size;
      app.evict();
      if (app.jobs.size !== size) panel.refresh();
      if (!app.jobs.size) { clearInterval(cleanup); cleanup = undefined; }
    }, 60_000).unref();
  };
  async function drain(event: AgentBeforeSettleEvent) {
    if (event.outcome !== 'completed' || closing) return;
    const minutes = app.settings.headlessWaitMinutes;
    // A job's delegates must not extend the lifetime of a headless root.
    if (app.running('headless').length) {
      process.stderr.write('[bitter-pi] Waiting for background agents to finish. Press Ctrl+C to exit now.\n');
      const timeout = minutes ? setTimeout(() => {
        process.stderr.write(`[bitter-pi] Stopping background agents after ${minutes} min.\n`);
        for (const j of app.running('headless')) app.stop(j, 'session_end');
      }, minutes * 60_000) : undefined;
      try { await app.waitForAll('headless'); } finally { clearTimeout(timeout); }
    }
    const message = take();
    if (message && !closing) return { entries: [...event.entries, { type: 'custom_message' as const, ...message }], continue: true };
  }

  pi.on('session_start', (_, ctx) => {
    const trusted = ctx.isProjectTrusted();
    // The factory already loaded global settings and profiles for an untrusted start.
    const reload = trusted || !!app.ctx;
    app.cwd = ctx.cwd;
    if (reload) Object.assign(app.settings, settings(ctx.cwd, trusted));
    app.restore(ctx);
    offDispose?.();
    const id = ctx.sessionManager.getSessionId();
    offDispose = registerSessionResourceCleanup(session => {
      if (session !== undefined && session !== id) return;
      offDispose?.();
      void app.files.reset().catch(console.error);
    });
    if (reload) {
      app.reload(ctx);
      // Re-registering an unchanged tool makes Pi rebuild the whole tool inventory.
      const [agent] = controls(app);
      if (agent.description !== tools[0].description || !isDeepStrictEqual(agent.parameters, tools[0].parameters)) {
        pi.registerTool(agent);
        tools[0] = agent;
      }
    }
    offProgram ??= pi.events.on('bitter-pi:agents:program', data => {
      const { root, line, attach } = data as { root: unknown; line: Lineage; attach: (controls: ProgramAgents) => void };
      if (root === ctx.sessionManager) attach(app.program(line));
    });
    offStatus ??= pi.events.on('bitter-pi:agents:status', reply => {
      if (typeof reply === 'function') reply({ busy: closing || !!pending.size || app.busy() });
    });
  });
  registerWorkers(pi, app.settings);
  pi.on('session_before_tree', ({ preparation }, ctx) => { app.records.departing = { leaf: preparation.oldLeafId, ctx }; });
  pi.on('session_tree', async (_, ctx) => { app.restore(ctx); app.notify(); await app.files.reset(); });
  pi.on('before_agent_start', () => app.records.lostMessage());
  pi.on('agent_start', (_, ctx) => {
    busy = true;
    if (ctx.mode === 'print' || ctx.mode === 'json') offDrain ??= pi.on('agent_before_settle', drain);
  });
  pi.on('agent_end', () => app.files.reset());
  pi.on('agent_settled', () => {
    busy = false;
    app.notify();
    if (offTurn && !pending.size && !app.running('headless').length) { offTurn(); offTurn = undefined; }
  });
  pi.on('session_shutdown', async () => {
    closing = true;
    clearTimeout(wake); clearInterval(cleanup);
    offDispose?.(); offProgram?.(); offTurn?.(); offDrain?.(); panel.dispose();
    await app.close();
    offStatus?.();
  });
}
