import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { isKeyRelease, matchesKey } from '@earendil-works/pi-tui';
import { active } from './records.ts';
import { activity, maxRows } from '../shared/activity.ts';
import type { Context, Job, Profile, RecordData, Settings } from './types.ts';
import { notify } from '../shared/notify.ts';
import { entry, line, roster } from './roster.ts';

export type API = {
  settings: Settings;
  externalSettings?: boolean;
  ticking?(): boolean;
  profiles(): Profile[];
  list(): Job[];
  active?(): Job[];
  monitor(open: boolean): void;
  withSaved(live: Job[]): RecordData[];
  stop(run: Job): boolean;
  steer(id: string, message: string): boolean;
  launch(ctx: Context, profile: Profile | RecordData, message: string): void | Promise<void>;
};

type Entry = ReturnType<typeof entry>;
let menuModule: Promise<typeof import('./menu.ts')> | undefined;

export function ui(pi: ExtensionAPI, app: API) {
  let screen: Context['ui'] | undefined;
  let unsubscribe: (() => void) | undefined;
  let view: ReturnType<typeof activity> | undefined;
  let terminal = false, opening = false;
  let updateMenu: ((jobs: RecordData[]) => void) | undefined;
  let lastStatus = '', lastText = '';
  let rows: Entry[] = [], total = 0, queued = 0;
  let options = '';

  function render(jobs: Job[]) {
    if (!screen || (!jobs.length && !lastStatus && !total && !lastText)) return;
    const { widgetMode, showCost, showModel } = app.settings;
    const visible = widgetMode === 'off' ? [] : jobs;
    const status = jobs.length && (!terminal || !visible.length) ? jobs.length + (jobs.length === 1 ? ' agent' : ' agents') + ' active · /agents' : '';
    if (status !== lastStatus) {
      screen.setStatus('subagents', status || undefined);
      lastStatus = status;
    }
    const next = visible.slice(0, maxRows).map(entry);
    if (!terminal) {
      const text = next.map(r => [r.name, r.profile, r.queued && 'queued'].filter(Boolean).join(' · '));
      if (visible.length > next.length) text.push('+' + (visible.length - next.length) + ' more · /agents');
      const key = text.join('\n');
      if (key !== lastText) screen.setWidget('subagents', text.length ? text : undefined);
      lastText = key;
      return;
    }
    const key = [widgetMode, showCost, showModel].join(':');
    const waiting = visible.reduce((n, j) => n + Number(j.status === 'queued'), 0);
    const unchanged = queued === waiting && options === key && total === visible.length && rows.every((r, i) => r.job === next[i].job
      && r.name === next[i].name && r.profile === next[i].profile && r.title === next[i].title && r.start === next[i].start && r.queued === next[i].queued);
    if (unchanged) return;
    options = key;
    total = visible.length;
    queued = waiting;
    rows = next;
    // The shared layout chooses how many rows fit on each draw.
    const queuedAfter = [queued];
    for (const row of rows) queuedAfter.push(queuedAfter.at(-1)! - Number(row.queued));
    view?.update('agents', !total ? [] : [{
      name: 'agent', count: total, timed: rows.some(r => !r.queued),
      overflow(shown) {
        const pending = queuedAfter[shown], running = total - shown - pending;
        return '+' + [running && `${running} running`, pending && `${pending} queued`].filter(Boolean).join(' · ');
      },
      render: (width, limit, now, theme) => roster(rows, width, limit, now, app.settings, theme),
    }]);
  }

  pi.on('session_start', (_, ctx) => {
    if (!ctx.hasUI || screen) return;
    screen = ctx.ui;
    terminal = ctx.mode === 'tui';
    if (!terminal) return;
    view = activity(pi, screen);
    unsubscribe = screen.onTerminalInput(data => {
      if (opening || !total || isKeyRelease(data) || !matchesKey(data, 'down') || !view?.focused() || ctx.ui.getEditorText()) return;
      void open(ctx);
      return { consume: true };
    });
  });

  // Mount immediately (including the first menu selection). Subsequent TUI
  // transitions in the same burst need only one fleet scan before paint.
  let pending = false;
  function schedule() {
    if (!terminal || (!total && !lastStatus)) return refresh();
    if (pending) return;
    pending = true;
    queueMicrotask(() => { if (pending) refresh(); });
  }
  function refresh() {
    pending = false;
    if (!screen) return;
    try {
      render(app.active?.() ?? app.list().filter(active));
      updateMenu?.(app.withSaved(app.list()));
    } catch (error) {
      console.error('Agent display failed:', error);
      dispose(false, true);
    }
  }
  // RPC commands can supply their own UI without a mounted session screen.
  let generation = 0;
  async function open(ctx: Context) {
    if (!ctx.hasUI || opening) return;
    const original = generation;
    opening = true;
    try {
      const { menu } = await (menuModule ??= import('./menu.ts'));
      if (generation !== original) return;
      await menu(ctx, { ...app, ticking: () => !!view?.ticking() }, listener => { updateMenu = listener; });
    }
    catch (error) { if (generation === original) notify(ctx, line(String(error)), 'error'); }
    finally { opening = false; updateMenu = undefined; }
    refresh();
  }
  pi.registerCommand('agents', { description: 'Manage agent runs and view profiles and settings', handler: (_, ctx) => open(ctx) });
  // Independent releases: a broken status line must not strand the widget, a
  // shared clock, or the children whose shutdown runs after this adapter.
  function release(clear: () => void) {
    try { clear(); } catch (error) { console.error('Agent display cleanup failed:', error); }
  }
  function dispose(stale = false, failed = false) {
    generation++;
    pending = false;
    const ui = screen, panel = view, off = unsubscribe;
    screen = view = unsubscribe = updateMenu = undefined;
    if (off) release(off);
    if (!stale && ui) {
      if (lastStatus || failed) release(() => ui.setStatus('subagents', undefined));
      if (lastText || (failed && !terminal)) release(() => ui.setWidget('subagents', undefined));
      if (panel && total) release(() => panel.update('agents', []));
    }
    if (panel) release(() => panel.release(stale));
    // Don't retain live jobs or suppress the first paint after a rebind.
    rows = [];
    total = queued = 0;
    lastStatus = lastText = options = '';
  }
  return { refresh, schedule, dispose };
}
