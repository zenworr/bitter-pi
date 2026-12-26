import { isDeepStrictEqual } from 'node:util';
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { isChild, type Lineage, type ProgramAgents } from '../shared/children.ts';
import { join } from '../shared/processes.ts';
import { onDispose } from '../shared/session-close.ts';
import { registerWorkers } from '../shared/workers.ts';
import { Agents } from './agents.ts';
import { agentHistory, launch } from './controls.ts';
import { noticeType } from './records.ts';
import { settings } from './profiles.ts';
import { registerNotices, ui } from './ui.ts';

export default function agents(pi: ExtensionAPI) {
  if (isChild()) return;
  const app = new Agents(pi);
  let offDispose: (() => void) | undefined, offProgram: (() => void) | undefined, offStatus: (() => void) | undefined;
  let cleanup: NodeJS.Timeout | undefined;
  const panel = ui(pi, {
    settings: app.settings, list: () => [...app.jobs.values()],
    active: () => app.running().filter(j => app.records.here(j)), withSaved: live => app.records.withSaved(live),
    profiles: () => app.reload(),
    monitor: open => app.hub.delivery.monitor(open),
    stop: run => app.jobs.get(run.id) === run && app.stop(run, 'user'), steer: (id, message) => app.steer(app.jobs.get(id), message),
    launch(ctx, item, prompt) {
      const target = 'status' in item ? { resume: item.id, description: item.handle ?? item.type }
        : { subagent_type: item.name, description: item.name };
      app.spawn(ctx, { ...target, prompt }, undefined, true);
    },
  });
  app.refresh = panel.schedule;
  let tool = launch(app);
  pi.registerTool(tool);
  registerNotices(pi, noticeType);
  // Parked, file-backed sessions expire after ten minutes. No timer for a running fleet.
  function expire() {
    cleanup = undefined;
    const size = app.jobs.size;
    const next = app.evict();
    if (app.jobs.size !== size) panel.refresh();
    if (Number.isFinite(next)) cleanup = setTimeout(expire, next).unref();
  }
  app.watch = () => { cleanup ??= setTimeout(expire, 600000).unref(); };
  pi.on('session_start', (_, ctx) => {
    const trusted = ctx.isProjectTrusted();
    const reload = trusted || !!app.ctx;
    app.cwd = ctx.cwd;
    if (reload) Object.assign(app.settings, settings(ctx.cwd, trusted));
    app.hub = join(pi, ctx);
    // Register after Processes so it closes the shared inbox before we await children.
    if (!app.ctx) pi.on('session_shutdown', shutdown);
    app.hub.agents = app;
    app.records.moving = () => app.hub.moved();
    app.restore(ctx);
    agentHistory(pi, ctx, app);
    offDispose?.();
    offDispose = onDispose(pi, ctx.sessionManager.getSessionId(), () => {
      clearTimeout(cleanup);
      panel.dispose(true); // SDK disposal invalidates the UI before invoking cleanup.
      app.records.disposed = true;
      app.refresh = () => {};
      void app.close().catch(console.error);
    });
    if (reload) {
      app.reload(ctx);
      const updated = launch(app);
      if (updated.description !== tool.description || !isDeepStrictEqual(updated.parameters, tool.parameters)) {
        pi.registerTool(updated); tool = updated;
      }
    }
    offProgram ??= pi.events.on('bitter-pi:agents:program', data => {
      const { root, line, attach } = data as { root: unknown; line: Lineage; attach: (controls: ProgramAgents) => void };
      if (root === ctx.sessionManager) attach(app.program(line));
    });
    offStatus ??= pi.events.on('bitter-pi:agents:status', reply => {
      if (typeof reply === 'function') { reply(app.status()); return; }
      // Sessions can share an SDK bus. A named request gets one identified reply.
      const request = reply as { sessionId?: unknown; respond?: unknown } | undefined;
      const { id } = app.hub.root;
      if (request?.sessionId === id && typeof request.respond === 'function') request.respond({ sessionId: id, ...app.status() });
    });
  });
  registerWorkers(pi, app.settings);
  pi.on('before_agent_start', () => app.records.lostMessage());
  pi.on('agent_settled', () => app.files.reset());
  async function shutdown() {
    clearTimeout(cleanup);
    offProgram?.(); panel.dispose();
    // An end listener can dispose the SDK session while other agents stop.
    try { await app.close(); }
    finally { offDispose?.(); offStatus?.(); }
  }
}
