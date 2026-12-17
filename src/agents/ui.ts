import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { isKeyRelease, matchesKey } from '@earendil-works/pi-tui';
import { active } from './records.ts';
import { activity, agentView, elapsed, maxRows } from '../shared/activity.ts';
import type { Context, Job, Profile, Settings } from './types.ts';

export type API = {
  settings: Settings;
  ticking?(): boolean;
  profiles(): Profile[];
  list(): Job[];
  stop(id: string): boolean;
  steer(id: string, message: string): boolean;
  mention(ctx: Context, handle: string, message: string): Promise<void>;
  detach(): boolean;
};

const { entry, roster, registerNotices, label, line } = agentView();
type Entry = ReturnType<typeof entry>;
export { label, line, registerNotices };
export const slug = (name: string) => name.toLowerCase().replace(/[^\w-]+/g, '-').slice(0, 64).replace(/^-+|-+$/g, '') || 'agent';

const symbol = { running: '●', queued: '○', stopped: '○', completed: '✓', steered: '✓', aborted: '◷', error: '✗' };
function profileTargets(app: API) {
  const names = new Map<string, string>();
  for (const p of app.profiles()) if (p.enabled !== false)
    names.set(slug(p.name), 'Start · ' + p.description.slice(0, 256));
  return names;
}

// IDs and secondary handles resolve, but show each conversation only once in the picker.
export function targets(app: API, profiles = profileTargets(app)) {
  const names = new Map<string, string | undefined>(profiles);
  const jobs = app.list();
  for (const job of jobs) {
    if (job.owner) continue;
    names.set(job.id, undefined);
    if (job.handle) names.set(job.handle, undefined);
    const name = job.alias ?? job.handle;
    if (name) names.set(name, `${symbol[job.status] ?? '?'} ${job.status} · ${job.type.slice(0, 64)} · ${job.description.slice(0, 256)}`);
  }
  for (const job of jobs) if (job.owner) names.delete(job.id.toLowerCase());
  names.delete('main');
  return names;
}

export function ui(pi: ExtensionAPI, app: API) {
  let screen: Context['ui'] | undefined;
  let unsubscribe: (() => void) | undefined;
  let view: ReturnType<typeof activity> | undefined;
  let terminal = false, opening = false;
  let updateMenu: ((jobs: Job[]) => void) | undefined;
  let completion: { row: number; start: number; prefix: string; profiles: Map<string, string> } | undefined;
  let lastStatus = '', lastText = '';
  let rows: Entry[] = [], total = 0;
  let options = '';

  function render(jobs: Job[]) {
    if (!screen || (!jobs.length && !lastStatus && !total && !lastText)) return;
    const { widgetMode, fleetView, showCost, showModel } = app.settings;
    const visible = fleetView || widgetMode === 'all' ? jobs : jobs.filter(j => widgetMode === 'background' && j.background);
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
      if ((!total && !lastStatus) || isKeyRelease(data) || !view?.focused()) return;
      if (matchesKey(data, 'ctrl+b') && app.detach()) {
        refresh();
        return { consume: true };
      }
      if (app.settings.fleetView && (matchesKey(data, 'down') || matchesKey(data, 'left')) && !ctx.ui.getEditorText()) {
        void open(ctx);
        return { consume: true };
      }
    });
    screen.addAutocompleteProvider(current => ({
      triggerCharacters: ['@'],
      applyCompletion: current.applyCompletion.bind(current),
      shouldTriggerFileCompletion: current.shouldTriggerFileCompletion?.bind(current),
      async getSuggestions(lines, row, col, options) {
        const files = await current.getSuggestions(lines, row, col, options).catch(() => null);
        const prefix = lines[row].slice(0, col).match(/(?:^|[\s。、？！])(@[\w-]*)$/)?.[1];
        if (options.signal.aborted) return files;
        if (!prefix || app.settings.agentMentions === 'off') { completion = undefined; return files; }
        // Profile discovery reads Markdown and package manifests. Reuse just the
        // labels while extending a mention, never for actual dispatch.
        const start = col - prefix.length;
        if (!completion || row !== completion.row || start !== completion.start
            || !(prefix.startsWith(completion.prefix) || completion.prefix.startsWith(prefix)))
          completion = { row, start, prefix, profiles: profileTargets(app) };
        completion.prefix = prefix;
        const query = prefix.slice(1).toLowerCase();
        const items = [];
        for (const [name, description] of targets(app, completion.profiles)) {
          if (!description || !name.startsWith(query) || !/^[\w-]+$/.test(name)) continue;
          items.push({ value: '@' + name, label: '@' + name, description: line(description) });
        }
        return items.length ? { prefix, items: [...items, ...(files?.items ?? [])] } : files;
      },
    }));
  });

  pi.on('input', async (event, ctx) => {
    if (ctx.mode !== 'tui' || event.source !== 'interactive' || app.settings.agentMentions === 'off') return;
    completion = undefined;
    if (!event.text.startsWith('@')) return;
    const match = /^@([\w-]+)\s+(\S.*)$/s.exec(event.text.trimEnd());
    if (!match) return;
    const message = match[2];
    let handle = match[1].toLowerCase();
    if (handle === 'main') return { action: 'transform', text: message, images: event.images };
    const names = targets(app);
    if (!names.has(handle)) handle = handle.replace(/^agent-/, '');
    if (!names.has(handle)) return;
    try {
      await app.mention(ctx, handle, message);
      ctx.ui.notify(`Sent to @${handle}`, 'info');
    } catch (error) { ctx.ui.notify(line(String(error)), 'error'); }
    return { action: 'handled' };
  });

  function refresh() {
    if (!screen) return;
    const jobs = app.list();
    render(jobs.filter(active));
    updateMenu?.(jobs);
  }
  async function open(ctx: Context) {
    if (!ctx.hasUI || opening) return;
    opening = true;
    try {
      const { menu } = await import('./menu.ts');
      await menu(ctx, { ...app, ticking: () => !!view?.ticking() }, listener => { updateMenu = listener; });
    }
    catch (error) { ctx.ui.notify(line(String(error)), 'error'); }
    finally { opening = false; updateMenu = undefined; completion = undefined; }
    refresh();
  }
  pi.registerCommand('agents', { description: 'Manage agents, profiles and settings', handler: (_, ctx) => open(ctx) });
  function dispose() {
    unsubscribe?.();
    unsubscribe = undefined;
    updateMenu = undefined;
    completion = undefined;
    render([]);
    screen = undefined;
    view?.release();
    view = undefined;
  }
  return { refresh, dispose };
}
