import { type AgentBeforeSettleEvent, type ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { Text } from '@earendil-works/pi-tui';
import { Agents } from './agents.ts';
import { controls } from './controls.ts';
import { notice, noticeType } from './records.ts';
import { settings } from './profiles.ts';
import { rpc } from './rpc.ts';
import { child } from './runner.ts';
import type { Job } from './types.ts';
import { ui } from './ui.ts';

export default function agents(pi: ExtensionAPI) {
  if (child.getStore()) return;
  const app = new Agents(pi);
  const { pending } = app;
  let offRpc: (() => void) | undefined, offTurn: (() => void) | undefined, offDrain: (() => void) | undefined;
  let wake: NodeJS.Timeout | undefined, cleanup: NodeJS.Timeout | undefined;
  let busy = false, closing = false;
  let group = new Set<Job>();
  const groups = new Set<Set<Job>>();
  const timers = new Map<Set<Job>, NodeJS.Timeout>();
  function release(batch: Set<Job>) {
    groups.delete(batch);
    clearTimeout(timers.get(batch)); timers.delete(batch);
  }
  function seal() {
    if (group.size > 1) {
      const batch = group;
      groups.add(batch);
      timers.set(batch, setTimeout(() => { release(batch); app.notify(); }, 30_000).unref());
    }
    group = new Set();
  }
  const jobs = () => [...app.jobs.values()];
  const panel = ui(pi, {
    settings: app.settings, list: jobs, profiles: () => app.reload(), detach: () => app.detach(),
    stop: id => app.stop(app.jobs.get(id)), steer: (id, message) => app.steer(app.jobs.get(id), message),
    mention: (ctx, handle, message) => app.mention(ctx, handle, message),
  });
  app.refresh = panel.refresh;
  const initial = controls(app);
  for (const tool of initial) pi.registerTool(tool);
  pi.registerMessageRenderer(noticeType, (message, { expanded }, theme) => {
    const details = message.details as { id: string; description: string; status: string; others?: unknown[]; lostWork?: boolean };
    if (!expanded && details && !details.lostWork) {
      const more = details.others?.length ? ` (+${details.others.length})` : '';
      return new Text(theme.fg('muted', `Agent ${details.id} · ${details.status} · ${details.description}${more}`), 0, 0);
    }
    return new Text(String(message.content), 0, 0);
  });

  function take() {
    clearTimeout(wake); wake = undefined;
    const held = new Set<Job>();
    for (const batch of groups) {
      if ([...batch].every(k => k.settled || k.consumed)) release(batch);
      else for (const k of batch) held.add(k);
    }
    const ready = [...pending].filter(j => !j.consumed && app.records.here(j) && !held.has(j));
    if (!ready.length) return;
    const content = (ready.length > 1 ? `${ready.length} background tasks finished.\n\n` : '') + ready.map(j => notice(j)).join('\n\n');
    const [first, ...others] = ready.map(j => {
      pending.delete(j);
      return { id: j.id, type: j.type, description: j.description, status: j.status, resultPreview: j.result?.slice(0, 500),
        toolUses: j.toolUses, turnCount: j.turns, durationMs: j.completedAt! - j.startedAt, totalTokens: j.usage?.totalTokens ?? 0 };
    });
    return { customType: noticeType, content, display: true, details: { ...first, others } };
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
  app.watch = j => {
    if (app.settings.defaultJoinMode === 'group' && j.background && busy) group.add(j);
    offTurn ??= pi.on('turn_end', event => {
      seal();
      if (event.message.role !== 'assistant' || !['aborted', 'error'].includes(event.message.stopReason)) flush();
    });
    cleanup ??= setInterval(() => {
      app.evict();
      if (!app.jobs.size) { clearInterval(cleanup); cleanup = undefined; }
    }, 60_000).unref();
  };
  async function drain(event: AgentBeforeSettleEvent) {
    if (event.outcome !== 'completed' || closing) return;
    const minutes = app.settings.headlessWaitMinutes;
    if (app.running().length) {
      process.stderr.write('[pi-subagents] Waiting for background work to finish. Press Ctrl+C to exit now.\n');
      const timeout = minutes ? setTimeout(() => {
        process.stderr.write(`[pi-subagents] Background work still running after ${minutes} min; stopping it.\n`);
        for (const j of app.running()) app.stop(j);
      }, minutes * 60_000) : undefined;
      try { await app.waitForAll(); } finally { clearTimeout(timeout); }
    }
    const message = take();
    if (message && !closing) return { entries: [...event.entries, { type: 'custom_message' as const, ...message }], continue: true };
  }

  pi.on('session_start', (_, ctx) => {
    const locationChanged = app.cwd !== ctx.cwd;
    app.cwd = ctx.cwd;
    app.restore(ctx);
    if (locationChanged || ctx.isProjectTrusted()) {
      if (locationChanged) Object.assign(app.settings, settings(ctx.cwd));
      app.reload(ctx);
      const [agent] = controls(app);
      if (locationChanged || agent.description !== initial[0].description) pi.registerTool(agent);
    }
    offRpc ??= rpc(app);
  });
  pi.on('session_tree', async (_, ctx) => { app.restore(ctx); app.notify(); await app.files.reset(); });
  pi.on('before_agent_start', () => app.records.lostMessage());
  pi.on('agent_start', (_, ctx) => {
    busy = true;
    if (ctx.mode === 'print' || ctx.mode === 'json') offDrain ??= pi.on('agent_before_settle', drain);
  });
  pi.on('cache_warming_decision', () => {
    if (!closing && app.running().some(j => !j.owner && j.background)) return { action: 'warm' };
  });
  pi.on('agent_end', () => app.files.reset());
  pi.on('agent_settled', () => {
    busy = false;
    if (group.size) seal();
    app.notify();
    if (!app.running().length && !pending.size) { offTurn?.(); offTurn = undefined; }
  });
  pi.on('session_shutdown', async () => {
    closing = true;
    clearTimeout(wake); clearInterval(cleanup);
    for (const batch of groups) release(batch);
    offTurn?.(); offDrain?.(); panel.dispose();
    await app.close();
    offRpc?.();
  });
}
