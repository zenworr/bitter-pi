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

function compact(text: string, width: number) {
  const clean = line(text);
  return visibleWidth(clean) <= width ? clean : stripTerminalSequences(truncateToWidth(clean, width, '…'));
}

// Keep the widget independent of the full /agents summary and mutable job records.
function entry(job: Job, settings: Settings) {
  const name = line(label(job));
  const detail = settings.widgetMode === 'all' || (settings.widgetMode === 'background' && job.background);
  if (!detail) return { name, start: undefined, extra: '' };
  const cost = settings.showCost && (job.ownUsage ?? job.usage)?.cost?.total;
  const price = cost ? (cost < 0.01 ? ' <$0.01' : ' ~$' + cost.toFixed(2)) : '';
  const model = settings.showModel && job.model ? ' ' + compact(job.model.id, 22) : '';
  return { name, start: job.startedAt, extra: price + model };
}

type Entry = ReturnType<typeof entry>;

function elapsed(ms: number) {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  return ` ${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
}

function roster(rows: Entry[], width: number, now: number, arrow: boolean, theme?: Context['ui']['theme']) {
  const paint = (color: 'accent' | 'muted' | 'dim', s: string) => theme ? theme.fg(color, s) : s;
  const prefix = arrow && width >= 12 ? '↓ ' : '';
  let room = width - prefix.length;
  const parts: string[] = [];
  for (const { name, start } of rows) {
    // Reserve the count before admitting another agent. Only the first name may be clipped.
    const left = rows.length - parts.length - 1;
    if (parts.length) room -= 2;
    const space = room - (left ? ('  +' + left).length : 0);
    let time = start === undefined ? '' : elapsed(now - start);
    const nameWidth = visibleWidth(name);
    if (parts.length && nameWidth + time.length > space) break;
    if (space < 3 && nameWidth > space) return truncateToWidth('+' + rows.length, width, '…');
    // Keep the first clock visible when a long alias would crowd it out.
    if (space < time.length + 3) time = '';
    const available = space - time.length;
    const title = nameWidth <= available ? name : truncateToWidth(name, available, '…');
    parts.push(paint('accent', title) + (time && paint('dim', time)));
    room -= nameWidth + time.length;
  }
  // Optional metadata never displaces an agent.
  const hidden = rows.length - parts.length;
  if (hidden) parts.push(paint('muted', '+' + hidden));
  else for (let i = 0; i < rows.length; i++) {
    const { extra } = rows[i];
    const size = visibleWidth(extra);
    if (size && size <= room) {
      parts[i] += paint('dim', extra);
      room -= size;
    }
  }
  return (prefix && paint('dim', prefix)) + parts.join('  ');
}

export function ui(pi: ExtensionAPI, app: API) {
  let screen: Context['ui'] | undefined;
  let unsubscribe: (() => void) | undefined;
  let focused = () => true;
  let terminal = false;
  let lastStatus = '', lastText = '';
  let rows: Entry[] = [];
  let below = false;
  let second: number | undefined;
  let clock: NodeJS.Timeout | undefined;
  let epoch = 0;
  const tickAt = (now: number) => Math.floor((now - epoch) / 1000);
  let redraw: (() => void) | undefined;

  function render(jobs: Job[]) {
    if (!screen || (!jobs.length && !lastStatus)) return;
    const { widgetMode, fleetView } = app.settings;
    const foreground = terminal && jobs.some(j => !j.owner && !j.background);
    const hint = foreground ? ' · ctrl+b detach' : '';
    const status = jobs.length ? `${jobs.length} active · /agents${hint}` : '';
    if (status !== lastStatus) {
      screen.setStatus('subagents', status || undefined);
      lastStatus = status;
    }
    const visible = fleetView || widgetMode === 'all' ? jobs : jobs.filter(j => widgetMode === 'background' && j.background);
    const next = visible.map(job => entry(job, app.settings));
    if (!terminal) {
      const text = stripTerminalSequences(roster(next, 100, Date.now(), false));
      if (text !== lastText) screen.setWidget('subagents', text ? [text] : undefined);
      lastText = text;
      return;
    }
    // Pi stops drawing frames when the parent goes idle. Share one clock across the roster.
    const timed = next.some(row => row.start !== undefined);
    if (timed && !clock) {
      epoch = Date.now(); // Align cached frames with these ticks, not wall-clock seconds.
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
      redraw = undefined;
      return;
    }
    if (redraw && below === fleetView) {
      const unchanged = rows.length === next.length && rows.every((r, i) => r.name === next[i].name
        && r.start === next[i].start && r.extra === next[i].extra);
      if (unchanged && (second === undefined || second === tickAt(Date.now()))) return;
      rows = next;
      redraw();
      return;
    }
    below = fleetView;
    second = undefined;
    rows = next;
    screen.setWidget('subagents', (tui, theme) => {
      const focus = 'getFocusedComponent' in tui && tui.getFocusedComponent;
      if (typeof focus === 'function') focused = () => 'getText' in (focus.call(tui) ?? {});
      redraw = () => tui.requestRender();
      let previous: Entry[] | undefined, columns: number, lines: string[];
      return {
        render(width) {
          const now = Date.now();
          const tick = tickAt(now);
          if (previous !== rows || columns !== width || (second !== undefined && tick !== second)) {
            lines = [roster(rows, width, now, below, theme)];
            previous = rows;
            columns = width;
            second = clock ? tick : undefined;
          }
          return lines;
        },
        invalidate() { previous = undefined; },
      };
    }, { placement: below ? 'belowEditor' : 'aboveEditor' });
  }

  pi.on('session_start', (_, ctx) => {
    if (!ctx.hasUI || screen) return;
    screen = ctx.ui;
    terminal = ctx.mode === 'tui';
    if (!terminal) return;
    unsubscribe = screen.onTerminalInput?.(data => {
      if (!lastStatus || isKeyRelease(data) || !focused()) return;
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
