import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { isKeyRelease, matchesKey, stripTerminalSequences, truncateToWidth, visibleWidth } from '@earendil-works/pi-tui';
import { active } from './records.ts';
import type { Context, Job, Profile, Settings } from './types.ts';

export type API = {
  settings: Settings;
  profiles(): Profile[];
  list(): Job[];
  stop(id: string): boolean;
  steer(id: string, message: string): boolean;
  mention(ctx: Context, handle: string, message: string): Promise<void>;
  detach(): boolean;
};

export const label = (job: Job) => job.owner ? job.type : `@${job.alias ?? job.handle ?? job.type}`;
export const line = (text: string) => stripTerminalSequences(text).replace(/[\s\p{Cc}]+/gu, ' ');
export const slug = (name: string) => name.toLowerCase().replace(/[^\w-]+/g, '-').slice(0, 64).replace(/^-+|-+$/g, '') || 'agent';

// IDs and secondary handles resolve, but show each conversation only once in the picker.
export function targets(app: API) {
  const names = new Map<string, string | undefined>();
  for (const p of app.profiles()) if (p.enabled !== false) names.set(slug(p.name), `Start · ${p.description}`);
  const jobs = app.list();
  for (const job of jobs) {
    if (job.owner) continue;
    names.set(job.id, undefined);
    if (job.handle) names.set(job.handle, undefined);
    const name = job.alias ?? job.handle;
    if (name) names.set(name, `${job.status} · ${job.type} · ${job.description}`);
  }
  for (const job of jobs) if (job.owner) names.delete(job.id.toLowerCase());
  names.delete('main');
  return names;
}

const maxRows = 4;
type Theme = Context['ui']['theme'];

// Snapshot labels on fleet changes. Read only scalar statistics on the shared clock.
function entry(job: Job, mode: Settings['widgetMode']) {
  const detail = mode === 'all' || (mode === 'background' && !!job.background);
  return { job, detail, name: line(label(job)), title: detail ? line(job.description.slice(0, 512)) : '',
    start: job.startedAt, queued: job.status === 'queued' };
}
type Entry = ReturnType<typeof entry>;

function elapsed(ms: number) {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  return Math.floor(seconds / 60) + ':' + String(seconds % 60).padStart(2, '0');
}

function short(n: number) {
  if (n < 1000) return String(n);
  if (n < 999500) return Math.round(n / 1000) + 'k';
  return Math.round(n / 1e6) + 'M';
}

function cell(text: string, width: number) {
  const clipped = visibleWidth(text) <= width ? text : truncateToWidth(text, width, '…');
  return clipped + ' '.repeat(Math.max(0, width - visibleWidth(clipped)));
}

function stats(row: Entry, width: number, now: number, theme: Theme) {
  const { job, start, queued } = row;
  if (queued) return theme.fg('dim', width >= 19 ? 'queued' : '');
  if (width < 11) return '';
  const time = theme.fg('dim', elapsed(now - start).padStart(width >= 38 ? 6 : 4));
  if (width < 22) return time;
  const wide = width >= 74;
  const pct = job.contextPercent;
  const context = pct === undefined ? '—' : Math.round(pct) + '%';
  const color = pct === undefined ? 'dim' : pct >= 90 ? 'error' : pct >= 75 ? 'warning' : 'accent';
  const fields = [theme.fg(color, context.padStart(4)) + (wide ? theme.fg('dim', ' ctx') : ''), time];
  if (width >= 29) fields.unshift(theme.fg('muted', short(job.runTokens ?? 0).padStart(5)) + (wide ? theme.fg('dim', ' tok') : ''));
  if (width >= 38) {
    const count = (n: number, unit: string, icon: string) => theme.fg('muted',
      short(n).padStart(3) + (wide ? ' ' + unit + (n === 1 ? ' ' : 's') : icon));
    fields.unshift(count(job.turns, 'turn', '↻'), count(job.runTools ?? 0, 'tool', '⚙'));
  }
  return fields.join(wide ? '  ' : ' ');
}

function roster(rows: Entry[], total: number, width: number, limit: number, now: number, settings: Settings, theme: Theme) {
  const shown = rows.slice(0, limit);
  const right = shown.map(row => row.detail ? stats(row, width, now, theme) : '');
  const gap = width >= 52 ? 2 : 1;
  const space = Math.max(1, width - 2 - gap - Math.max(0, ...right.map(visibleWidth)));
  const titles = width >= 52 && space >= 18;
  const names = Math.min(titles ? space - 10 : space, 22, Math.max(8, ...shown.map(r => visibleWidth(r.name))));
  const lines = shown.map(({ job, detail, name, title, queued }, i) => {
    const dot = queued ? theme.fg('dim', '○ ') : theme.fg('success', '● ');
    if (!detail) return truncateToWidth(dot + theme.bold(theme.fg('accent', name)), width);
    const size = width - 2 - visibleWidth(right[i]);
    let left = theme.bold(theme.fg('accent', cell(name, titles ? names : Math.max(1, size - gap))));
    if (titles) {
      const cost = settings.showCost && (job.ownUsage ?? job.usage)?.cost?.total;
      const price = cost ? (cost < 0.01 ? '<$0.01' : '~$' + cost.toFixed(2)) : '';
      const model = settings.showModel && job.model ? line(job.model.id) : '';
      const description = [price, model, title].filter(Boolean).join(' ');
      left += '  ' + theme.fg('text', cell(description, size - names - gap - 2));
    }
    return truncateToWidth(dot + left + ' '.repeat(gap) + right[i], width);
  });
  if (total > shown.length) lines.push(theme.fg('muted', truncateToWidth('  +' + (total - shown.length) + ' more · /agents', width)));
  return lines;
}

export function ui(pi: ExtensionAPI, app: API) {
  let screen: Context['ui'] | undefined;
  let unsubscribe: (() => void) | undefined;
  let focused = () => true;
  let terminal = false;
  let lastStatus = '', lastText = '';
  let rows: Entry[] = [], total = 0;
  let second: number | undefined;
  let clock: NodeJS.Timeout | undefined;
  let epoch = 0;
  const tickAt = (now: number) => Math.floor((now - epoch) / 1000);
  let redraw: (() => void) | undefined;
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
    // Pi stops drawing frames when the parent goes idle. Share one clock across the roster.
    const timed = next.some(row => row.detail && !row.queued);
    if (timed && !clock) {
      epoch = Date.now();
      clock = setInterval(() => {
        if (second !== undefined && second !== tickAt(Date.now())) redraw?.();
      }, 1000).unref();
    } else if (!timed && clock) {
      clearInterval(clock);
      clock = undefined;
    }
    if (!next.length) {
      if (rows.length) screen.setWidget('subagents', undefined);
      rows = [];
      total = 0;
      redraw = undefined;
      return;
    }
    const key = [widgetMode, showCost, showModel].join(':');
    const unchanged = options === key && total === visible.length && rows.every((r, i) => r.job === next[i].job
      && r.detail === next[i].detail && r.name === next[i].name && r.title === next[i].title && r.start === next[i].start && r.queued === next[i].queued);
    if (unchanged && (second === undefined || second === tickAt(Date.now()))) return;
    options = key;
    total = visible.length;
    rows = next;
    if (redraw) { redraw(); return; }
    second = undefined;
    screen.setWidget('subagents', (tui, theme) => {
      const focus = 'getFocusedComponent' in tui && tui.getFocusedComponent;
      if (typeof focus === 'function') focused = () => 'getText' in (focus.call(tui) ?? {});
      redraw = () => tui.requestRender();
      let previous: Entry[] | undefined, columns: number, height: number, lines: string[];
      return {
        render(width) {
          const now = Date.now();
          const tick = tickAt(now);
          const available = tui.terminal?.rows ?? 24;
          if (previous !== rows || columns !== width || height !== available || (second !== undefined && tick !== second)) {
            const limit = Math.max(1, Math.min(maxRows, Math.floor(available / 5)));
            lines = roster(rows, total, width, limit, now, app.settings, theme);
            previous = rows;
            columns = width;
            height = available;
            second = clock ? tick : undefined;
          }
          return lines;
        },
        invalidate() { previous = undefined; },
      };
    }, { placement: 'aboveEditor' });
  }

  pi.on('session_start', (_, ctx) => {
    if (!ctx.hasUI || screen) return;
    screen = ctx.ui;
    terminal = ctx.mode === 'tui';
    if (!terminal) return;
    unsubscribe = screen.onTerminalInput?.(data => {
      if ((!total && !lastStatus) || isKeyRelease(data) || !focused()) return;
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
        if (!prefix || app.settings.agentMentions === 'off' || options.signal.aborted) return files;
        const query = prefix.slice(1).toLowerCase();
        const items = [...targets(app)].flatMap(([name, description]) => description && name.startsWith(query)
          ? [{ value: `@${name}`, label: `@${name}`, description: line(description) }] : []);
        return items.length ? { prefix, items: [...items, ...(files?.items ?? [])] } : files;
      },
    }));
  });

  pi.on('input', async (event, ctx) => {
    if (ctx.mode !== 'tui' || event.source !== 'interactive' || app.settings.agentMentions === 'off') return;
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
    } catch (error) { ctx.ui.notify(String(error), 'error'); }
    return { action: 'handled' };
  });

  const refresh = () => { if (screen) render(app.list().filter(active)); };
  async function open(ctx: Context) {
    if (!ctx.hasUI) return;
    try { await (await import('./menu.ts')).menu(ctx, app); }
    catch (error) { ctx.ui.notify(String(error), 'error'); }
    refresh();
  }
  pi.registerCommand('agents', { description: 'Manage agents, profiles and settings', handler: (_, ctx) => open(ctx) });
  function dispose() {
    unsubscribe?.();
    unsubscribe = undefined;
    render([]);
    screen = undefined;
    focused = () => true;
  }
  return { refresh, dispose };
}
