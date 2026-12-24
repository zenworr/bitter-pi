import { isDeepStrictEqual } from 'node:util';
import { registerSessionResourceCleanup } from '@earendil-works/pi-ai';
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { isChild, type Lineage, type ProgramAgents } from '../shared/children.ts';
import { join } from '../shared/processes.ts';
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
    settings: app.settings, list: () => [...app.jobs.values()].filter(j => app.records.here(j)),
    active: () => app.running().filter(j => app.records.here(j)), withSaved: live => app.records.withSaved(live),
    profiles: () => app.reload(),
    stop: id => app.stop(app.jobs.get(id)), steer: (id, message) => app.steer(app.jobs.get(id), message),
    launch(ctx, item, prompt) {
      app.spawn(ctx, { description: prompt.slice(0, 80), prompt,
        ...('status' in item ? { resume: item.id } : { subagent_type: item.name }) }, undefined, true);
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
    app.hub.agents = app;
    app.records.moving = () => app.hub.moved();
    app.restore(ctx);
    agentHistory(pi, ctx, app);
    offDispose?.();
    const id = ctx.sessionManager.getSessionId();
    offDispose = registerSessionResourceCleanup(session => {
      if (session !== undefined && session !== id) return;
      offDispose?.();
      clearTimeout(cleanup);
      panel.cancel(); // SDK disposal invalidates the UI before invoking cleanup.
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
  pi.on('agent_end', () => app.files.reset());
  pi.on('agent_settled', () => app.settled());
  pi.on('session_shutdown', async () => {
    clearTimeout(cleanup);
    offDispose?.(); offProgram?.(); panel.dispose();
    await app.close();
    offStatus?.();
  });
}
