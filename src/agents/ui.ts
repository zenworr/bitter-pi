import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { isKeyRelease, matchesKey } from '@earendil-works/pi-tui';
import { active, isLive } from './records.ts';
import { activity, agentView, elapsed, maxRows } from '../shared/activity.ts';
import type { Context, Job, Owner, Profile, RecordData, Settings } from './types.ts';

export type API = {
  settings: Settings;
  ticking?(): boolean;
  profiles(): Profile[];
  list(): Job[];
  withSaved(live: Job[]): RecordData[];
  stop(id: string): boolean;
  steer(id: string, message: string): boolean;
  launch(ctx: Context, profile: Profile | RecordData, message: string): void;
  detach(): boolean;
};

const { entry, roster, registerNotices, label: viewLabel, line } = agentView();
type Entry = ReturnType<typeof entry>;
export { line, registerNotices };
export const label = (owner: Owner | RecordData) => 'program' in owner && owner.program ? 'JavaScript job'
  : isLive(owner) ? viewLabel(owner) : `@${owner.handle ?? owner.type}`;

export function ui(pi: ExtensionAPI, app: API) {
  let screen: Context['ui'] | undefined;
  let unsubscribe: (() => void) | undefined;
  let view: ReturnType<typeof activity> | undefined;
  let terminal = false, opening = false;
  let updateMenu: ((jobs: RecordData[]) => void) | undefined;
  let lastStatus = '', lastText = '';
  let rows: Entry[] = [], total = 0;
  let options = '';

  function render(jobs: Job[]) {
    if (!screen || (!jobs.length && !lastStatus && !total && !lastText)) return;
    const { widgetMode, showCost, showModel } = app.settings;
    const visible = widgetMode === 'off' ? [] : jobs;
    const foreground = terminal && jobs.some(j => !j.owner && !j.background);
    const count = jobs.length && (!terminal || !visible.length) ? jobs.length + ' active · /agents' : '';
    const status = [count, foreground && 'ctrl+b detach'].filter(Boolean).join(' · ');
    if (status !== lastStatus) {
      screen.setStatus('subagents', status || undefined);
      lastStatus = status;
    }
    const next = visible.slice(0, maxRows).map(j => entry(j, widgetMode));
    if (!terminal) {
      const text = next.map(r => r.name + (!r.detail ? '' : r.queued ? ' queued' : ' ' + elapsed(Date.now() - r.start)));
      if (visible.length > next.length) text.push('+' + (visible.length - next.length) + ' more · /agents');
      const key = text.join('\n');
      if (key !== lastText) screen.setWidget('subagents', text.length ? text : undefined);
      lastText = key;
      return;
    }
    const key = [widgetMode, showCost, showModel].join(':');
    const unchanged = options === key && total === visible.length && rows.every((r, i) => r.job === next[i].job
      && r.detail === next[i].detail && r.name === next[i].name && r.title === next[i].title && r.start === next[i].start && r.queued === next[i].queued);
    if (unchanged) return;
    options = key;
    total = visible.length;
    rows = next;
    view?.update('agents', !total ? [] : [{
      name: 'agent', count: total, timed: rows.some(r => r.detail && !r.queued),
      render: (width, limit, now, theme) => roster(rows, width, limit, now, app.settings, theme),
    }]);
  }

  pi.on('session_start', (_, ctx) => {
    if (!ctx.hasUI || screen) return;
    screen = ctx.ui;
    terminal = ctx.mode === 'tui';
    if (!terminal) return;
    view = activity(pi, screen);
    unsubscribe = screen.onTerminalInput?.(data => {
      if (opening || (!total && !lastStatus) || isKeyRelease(data) || !view?.focused()) return;
      if (matchesKey(data, 'ctrl+b') && app.detach()) {
        refresh();
        return { consume: true };
      }
      if (total && (matchesKey(data, 'down') || matchesKey(data, 'left')) && !ctx.ui.getEditorText()) {
        void open(ctx);
        return { consume: true };
      }
    });
  });

  function refresh() {
    if (!screen) return;
    const jobs = app.list();
    render(jobs.filter(active));
    updateMenu?.(app.withSaved(jobs));
  }
  async function open(ctx: Context) {
    if (!ctx.hasUI || opening) return;
    opening = true;
    try {
      const { menu } = await import('./menu.ts');
      await menu(ctx, { ...app, ticking: () => !!view?.ticking() }, listener => { updateMenu = listener; });
    }
    catch (error) { ctx.ui.notify(line(String(error)), 'error'); }
    finally { opening = false; updateMenu = undefined; }
    refresh();
  }
  pi.registerCommand('agents', { description: 'Manage agent runs and view profiles and settings', handler: (_, ctx) => open(ctx) });
  function dispose() {
    unsubscribe?.();
    unsubscribe = undefined;
    updateMenu = undefined;
    render([]);
    screen = undefined;
    view?.release();
    view = undefined;
  }
  return { refresh, dispose };
}
