"use strict";
/** @import { ExtensionAPI, ExtensionContext, Theme } from '@earendil-works/pi-coding-agent' */
/** @import { Section } from './activity.ts' */
/** @typedef {ExtensionContext['ui']} Screen */

/** @param {typeof import('@earendil-works/pi-tui')} tui @param {number} maxRows */
module.exports = function panelFactory({ truncateToWidth }, maxRows) {
  // Budget includes the overflow line. Give each kind one slot before filling a second.
  /** @param {Section[]} parts @param {number} width @param {number} height @param {number} now @param {Theme} theme */
  function layout(parts, width, height, now, theme) {
    const budget = height < 15 ? 2 : height < 25 ? 4 : height < 40 ? 6 : maxRows;
    const total = parts.reduce((n, p) => n + p.count, 0);
    let free = Math.min(total, budget - Number(total > budget));
    const sizes = parts.map(() => 0);
    while (free) for (const [i, p] of parts.entries()) {
      if (free && sizes[i] < p.count) { sizes[i]++; free--; }
    }
    const lines = [], extra = [];
    for (const [i, p] of parts.entries()) {
      if (sizes[i]) lines.push(...p.render(width, sizes[i], now, theme));
      const n = p.count - sizes[i];
      if (n) extra.push(p.overflow?.(sizes[i]) ?? '+' + n + ' ' + p.name + (n === 1 ? '' : 's'));
    }
    if (extra.length) {
      const text = '  ' + extra.join(' · ');
      const fallback = '+' + (total - lines.length) + ' more';
      lines.push(theme.fg('muted', truncateToWidth(text.length <= width ? text : fallback, width)));
    }
    return lines;
  }

  /** @param {Screen} screen */
  function panel(screen) {
    /** @type {Section[]} */ let agents = [];
    /** @type {Section[]} */ let background = [];
    /** @type {Section[]} */ let parts = [];
    /** @type {NodeJS.Timeout | undefined} */ let clock;
    let epoch = 0, second = -1;
    /** @type {(() => void) | undefined} */ let redraw;
    let focused = () => true;
    /** @param {number} now */
    const tickAt = (now) => Math.floor((now - epoch) / 1000);
    /** @param {'agents' | 'background'} key @param {Section[]} sections */
    function update(key, sections) {
      if (key === 'agents') agents = sections; else background = sections;
      const mounted = parts.length > 0;
      parts = [...agents, ...background];
      if (!parts.length) {
        detach();
        if (mounted) screen.setWidget('bitter:activity', undefined);
        return;
      }
      const timed = parts.some(p => p.timed);
      if (timed && !clock) {
        epoch = Date.now();
        clock = setInterval(() => { if (second !== tickAt(Date.now())) redraw?.(); }, 1000).unref();
      } else if (!timed && clock) { clearInterval(clock); clock = undefined; }
      if (mounted) { redraw?.(); return; }
      screen.setWidget('bitter:activity', (tui, theme) => {
        const focus = 'getFocusedComponent' in tui && tui.getFocusedComponent;
        if (typeof focus === 'function') focused = () => 'getText' in (focus.call(tui) ?? {});
        redraw = () => tui.requestRender();
        /** @type {Section[] | undefined} */ let previous;
        let columns = -1, height = -1;
        /** @type {string[]} */ let lines;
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
    function detach() {
      clearInterval(clock);
      clock = undefined;
      agents = background = parts = [];
      redraw = undefined;
      focused = () => true;
    }
    return { update, detach, focused: () => focused(), ticking: () => !!clock };
  }

  // Pi loads extensions independently. Rendezvous once on this runner's synchronous
  // event bus, not a process-global registry. Never broadcast labels or tool arguments.
  /** @param {ExtensionAPI} pi @param {Screen} screen */
  return function activity(pi, screen) {
    const channel = 'bitter-pi:activity:v1';
    // Only a participant with the identical UI object can retrieve the panel.
    /** @type {WeakMap<Screen, ReturnType<typeof panel>>} */ const request = new WeakMap();
    pi.events?.emit?.(channel, request);
    const shared = request.get(screen);
    const view = shared ?? panel(screen);
    const off = shared ? undefined : pi.events?.on(channel, map => {
      if (map instanceof WeakMap) WeakMap.prototype.set.call(map, screen, view);
    });
    function release(stale = false) {
      // Direct SDK disposal invalidates the entire screen, including both sections.
      if (stale) view.detach();
      else off?.();
    }
    return { ...view, release };
  }
};
