import { isDeepStrictEqual } from 'node:util';
import type { ExtensionAPI, ExtensionFactory } from '@earendil-works/pi-coding-agent';
import { bindInputs } from '../shared/execution.ts';
import type { ExecutionInputs } from '../shared/inputs.ts';
import { isChild } from '../shared/children.ts';
import { join } from '../shared/processes.ts';
import { registerWorkers } from '../shared/workers.ts';
import { Agents } from './agents.ts';
import { agentHistory, launch } from './controls.ts';
import { noticeType } from './records.ts';
import { settings } from './profiles.ts';
import { registerNotices } from './roster.ts';
import { ui } from './ui.ts';

export function createAgents(inputs: ExecutionInputs): ExtensionFactory {
  const host = bindInputs(inputs);
  return pi => register(pi, host);
}

export default function agents(pi: ExtensionAPI) { register(pi); }

function register(pi: ExtensionAPI, inputs?: ExecutionInputs) {
  if (isChild(pi)) return;
  const app = new Agents(pi, inputs);
  let cleanup: NodeJS.Timeout | undefined;
  const panel = ui(pi, {
    settings: app.settings, externalSettings: !!inputs, list: () => [...app.jobs.values()],
    active: () => app.running().filter(j => app.records.here(j)), withSaved: live => app.records.withSaved(live),
    profiles: () => app.reload(),
    monitor: open => app.hub.delivery.monitor(open),
    stop: run => app.jobs.get(run.id) === run && app.stop(run, 'user'), steer: (id, message) => app.steer(app.jobs.get(id), message),
    async launch(ctx, item, prompt) {
      const target = 'status' in item ? { resume: item.id, description: item.handle ?? item.type }
        : { subagent_type: item.name, description: item.name };
      await app.launch(ctx, { ...target, prompt }, undefined, ctx.signal, true);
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
    const reload = !inputs && (trusted || !!app.ctx);
    app.cwd = ctx.cwd;
    if (reload) Object.assign(app.settings, settings(ctx.cwd, trusted));
    app.hub = join(pi, ctx, !inputs);
    app.hub.agents = app;
    app.records.moving = () => app.hub.moved();
    app.restore(ctx);
    agentHistory(pi, ctx, app);
    if (reload) {
      app.reload(ctx);
      const updated = launch(app);
      if (updated.description !== tool.description || !isDeepStrictEqual(updated.parameters, tool.parameters)) {
        pi.registerTool(updated); tool = updated;
      }
    }
  });
  pi.events.on('bitter-pi:agents:status', reply => {
    if (!app.hub || app.hub.disposed) return;
    if (typeof reply === 'function') { reply(app.status()); return; }
    // Sessions can share an SDK bus. A named request gets one identified reply.
    const request = reply as { sessionId?: unknown; respond?: unknown } | undefined;
    const { id } = app.hub.root;
    if (request?.sessionId === id && typeof request.respond === 'function') request.respond({ sessionId: id, ...app.status() });
  });
  registerWorkers(pi, app.settings);
  pi.on('before_agent_start', () => app.records.lostMessage());
  pi.on('agent_settled', () => app.files.reset());
  app.unmount = () => {
    clearTimeout(cleanup);
    panel.dispose(app.hub.disposed);
    app.refresh = () => {};
  };
}
