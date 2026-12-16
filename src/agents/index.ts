import { isDeepStrictEqual } from 'node:util';
import { type AgentBeforeSettleEvent, type ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { stripTerminalSequences, Text, truncateToWidth, visibleWidth } from '@earendil-works/pi-tui';
import { cell, elapsed, short } from '../shared/activity.ts';
import { Agents, child } from './agents.ts';
import { controls } from './controls.ts';
import { completion, noticeType } from './records.ts';
import { settings } from './profiles.ts';
import { rpc } from './rpc.ts';
import type { Job } from './types.ts';
import { line, ui } from './ui.ts';

// Keep the marker and name even when there isn't room for a complete stat.
function compact(names: string, title = '', stats = '', time = '') {
  const tails = [[stats, time].filter(Boolean).join('  '), time].filter(Boolean).map(s => '  ' + s);
  const reserve = title ? Math.min(visibleWidth(title), 8) + 2 : 0;
  const nameWidth = visibleWidth(names);
  let columns: number, lines: string[] | undefined;
  return {
    invalidate() { lines = undefined; },
    render(width: number) {
      if (lines && width === columns) return lines;
      const room = width - nameWidth;
      if (room <= 0) {
        lines = [truncateToWidth(names, width, width < 5 ? '' : '…', true)];
      } else {
        const tail = tails.find(s => visibleWidth(s) + reserve <= room) ?? '';
        const space = room - visibleWidth(tail);
        lines = [names + cell(title && space >= 5 ? '  ' + title : '', space) + tail];
      }
      columns = width;
      return lines;
    },
  };
}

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
  const tools = controls(app);
  for (const tool of tools) pi.registerTool(tool);
  type Receipt = {
    id: string; name?: string; description: string; status: string; resultPreview?: string;
    runTools?: number; runTokens?: number; toolUses?: number; totalTokens?: number; durationMs?: number;
  };
  pi.registerMessageRenderer<Receipt & { others?: Receipt[]; lostWork?: boolean }>(noticeType, (message, { expanded }, theme) => {
    const first = message.details;
    if (!first || first.lostWork) {
      const marker = first?.lostWork ? theme.fg('warning', '○ ') : '';
      if (expanded) return new Text(marker + stripTerminalSequences(String(message.content)), 0, 0);
      if (!first) return compact(theme.fg('muted', 'Agent notification'));
      const work = [first, ...(first.others ?? [])].map(r => r.description).filter(Boolean);
      return compact(marker + line(work.length ? 'Interrupted: ' + work.join(' · ') : String(message.content)));
    }
    const all = [first, ...(first.others ?? [])];
    const label = (r: Receipt) => line(r.name ? `@${r.name}` : r.description ?? '');
    // A steered wrap-up succeeded; aborted means a time or turn limit cut it short.
    const mark = ({ status }: Receipt) => status === 'completed' || status === 'steered' ? '✓'
      : status === 'aborted' ? '◷' : status === 'stopped' ? '○' : '✗';
    const colors = { '✗': 'error', '◷': 'warning', '○': 'muted', '✓': 'success' } as const;
    const icon = (symbol: keyof typeof colors) => theme.fg(colors[symbol], symbol);
    if (expanded) return new Text(all.map(r => [icon(mark(r)) + ' ' + theme.fg('accent', label(r)), theme.fg('muted', `${r.status} · ${r.id}`),
      r.name ? stripTerminalSequences(r.description) : undefined,
      stripTerminalSequences(r.resultPreview ?? '')].filter(Boolean).join('\n')).join('\n\n'), 0, 0);
    // Put incomplete agents first so a truncated row still names the one needing attention.
    const order = ['✗', '◷', '○', '✓'];
    const items = all.sort((a, b) => order.indexOf(mark(a)) - order.indexOf(mark(b)));
    const names = items.map(r => icon(mark(r)) + ' ' + theme.fg('accent', label(r))).join('  ');
    if (items.length > 1) return compact(names);

    // Older receipts carry cumulative counts across resumes, but duration is always per run.
    const lifetime = first.runTools == null && first.runTokens == null;
    const tools = lifetime ? first.toolUses : first.runTools;
    const tokens = lifetime ? first.totalTokens : first.runTokens;
    const counts = [tools != null && short(tools) + (tools === 1 ? ' tool' : ' tools'),
      tokens != null && short(tokens) + ' tok'].filter(Boolean).join('  ');
    const stats = counts && theme.fg('muted', counts + (lifetime ? ' (lifetime)' : ''));
    const time = first.durationMs != null && Number.isFinite(first.durationMs) ? theme.fg('dim', elapsed(first.durationMs)) : '';
    const title = first.name && first.description ? theme.fg('text', line(first.description).trim()) : '';
    return compact(names, title, stats, time);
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
    const trusted = ctx.isProjectTrusted();
    // The factory already loaded global settings and profiles for an untrusted start.
    const reload = trusted || !!app.ctx;
    app.cwd = ctx.cwd;
    if (reload) Object.assign(app.settings, settings(ctx.cwd, trusted));
    app.restore(ctx);
    if (reload) {
      app.reload(ctx);
      // Re-registering an unchanged tool makes Pi rebuild the whole tool inventory.
      const [agent] = controls(app);
      if (agent.description !== tools[0].description || !isDeepStrictEqual(agent.parameters, tools[0].parameters)) {
        pi.registerTool(agent);
        tools[0] = agent;
      }
    }
    offRpc ??= rpc(app);
  });
  pi.on('session_tree', async (_, ctx) => { app.restore(ctx); app.notify(); await app.files.reset(); });
  pi.on('before_agent_start', () => app.records.lostMessage());
  pi.on('agent_start', (_, ctx) => {
    busy = true;
    if (ctx.mode === 'print' || ctx.mode === 'json') offDrain ??= pi.on('agent_before_settle', drain);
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
