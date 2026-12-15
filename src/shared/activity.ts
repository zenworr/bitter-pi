import type { ExtensionAPI, ExtensionContext, Theme } from '@earendil-works/pi-coding-agent';
import { truncateToWidth, visibleWidth } from '@earendil-works/pi-tui';

export const maxRows = 8;
export function elapsed(ms: number) {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  return Math.floor(seconds / 60) + ':' + String(seconds % 60).padStart(2, '0');
}
export function short(n: number) {
  if (n < 1000) return String(n);
  if (n < 999500) return Math.round(n / 1000) + 'k';
  return Math.round(n / 1e6) + 'M';
}
export function cell(text: string, width: number) {
  const clipped = visibleWidth(text) <= width ? text : truncateToWidth(text, width, '…');
  return clipped + ' '.repeat(Math.max(0, width - visibleWidth(clipped)));
}

export type Section = {
  name: 'agent' | 'job' | 'watch'; count: number; timed: boolean;
  render(width: number, limit: number, now: number, theme: Theme): string[];
};

// Budget includes the overflow line. Give each kind one slot before filling a second.
function layout(parts: Section[], width: number, height: number, now: number, theme: Theme) {
  const budget = height < 15 ? 2 : height < 25 ? 4 : height < 40 ? 6 : maxRows;
  const total = parts.reduce((n, p) => n + p.count, 0);
  let free = Math.min(total, budget - Number(total > budget));
  const sizes = parts.map(() => 0);
  while (free) for (const [i, p] of parts.entries()) {
    if (free && sizes[i] < p.count) { sizes[i]++; free--; }
  }
  const lines: string[] = [], extra: string[] = [];
  for (const [i, p] of parts.entries()) {
    if (sizes[i]) lines.push(...p.render(width, sizes[i], now, theme));
    const n = p.count - sizes[i];
    if (n) extra.push('+' + n + ' ' + p.name + (n === 1 ? '' : p.name === 'watch' ? 'es' : 's'));
  }
  if (extra.length) {
    const text = '  ' + extra.join(' · ');
    const fallback = '+' + (total - lines.length) + ' more';
    lines.push(theme.fg('muted', truncateToWidth(text.length <= width ? text : fallback, width)));
  }
  return lines;
}

type Screen = ExtensionContext['ui'];
function panel(screen: Screen) {
  let agents: Section[] = [], background: Section[] = [], parts: Section[] = [];
  let clock: NodeJS.Timeout | undefined, epoch = 0, second = -1;
  let redraw: (() => void) | undefined, focused = () => true;
  const tickAt = (now: number) => Math.floor((now - epoch) / 1000);
  function update(key: 'agents' | 'background', sections: Section[]) {
    if (key === 'agents') agents = sections; else background = sections;
    const mounted = parts.length > 0;
    parts = [...agents, ...background];
    const timed = parts.some(p => p.timed);
    if (timed && !clock) {
      epoch = Date.now();
      clock = setInterval(() => { if (second !== tickAt(Date.now())) redraw?.(); }, 1000).unref();
    } else if (!timed && clock) { clearInterval(clock); clock = undefined; }
    if (!parts.length) {
      if (mounted) screen.setWidget('bitter:activity', undefined);
      redraw = undefined;
      focused = () => true;
      return;
    }
    if (mounted) { redraw?.(); return; }
    screen.setWidget('bitter:activity', (tui, theme) => {
      const focus = 'getFocusedComponent' in tui && tui.getFocusedComponent;
      if (typeof focus === 'function') focused = () => 'getText' in (focus.call(tui) ?? {});
      redraw = () => tui.requestRender();
      let previous: Section[] | undefined, columns: number, height: number, lines: string[];
      return {
        render(width) {
          const now = Date.now(), tick = tickAt(now), available = tui.terminal?.rows ?? 24;
          if (previous !== parts || columns !== width || height !== available || (clock && tick !== second)) {
            lines = layout(parts, width, available, now, theme);
            previous = parts; columns = width; height = available; second = tick;
          }
          return lines;
        },
        invalidate() { previous = undefined; },
      };
    }, { placement: 'aboveEditor' });
  }
  return { update, focused: () => focused() };
}

// Pi loads extensions independently. Rendezvous once on this runner's synchronous
// event bus, not a process-global registry. Never broadcast labels or tool arguments.
export function activity(pi: ExtensionAPI, screen: Screen) {
  const channel = 'bitter-pi:activity:v1';
  // Only a participant with the identical UI object can retrieve the panel.
  const request = new WeakMap<Screen, ReturnType<typeof panel>>();
  pi.events?.emit?.(channel, request);
  const shared = request.get(screen);
  const view = shared ?? panel(screen);
  const off = shared ? undefined : pi.events?.on(channel, map => {
    if (map instanceof WeakMap) WeakMap.prototype.set.call(map, screen, view);
  });
  return { ...view, release: () => off?.() };
}
