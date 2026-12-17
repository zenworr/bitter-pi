'use strict';
const { shortId } = require('./render.cjs');
const { stripTerminalSequences, truncateToWidth, visibleWidth } = require('./host.cjs');
/** @typedef {typeof import('../shared/activity.ts')} Layout */
/** @import { ExtensionAPI, ExtensionContext, Theme } from '@earendil-works/pi-coding-agent' */
/** @import { Job } from './types.ts' */

/** @param {Job} x */
function row(x) {
  const text = stripTerminalSequences((x.label || '').slice(0, 512)).replace(/[\s\p{Cc}\p{Bidi_Control}]+/gu, ' ').trim();
  const note = x.deliveryError ? 'retry' : x.wake === 'pending' ? 'wake pending'
    : x.state !== 'running' ? x.state : x.wake === 'enabled' ? 'on exit' : '';
  return {
    text: text || shortId(x.id) || 'Background job', note, start: x.startedAt, end: x.endedAt,
    deadline: x.state === 'running' || x.state === 'starting' ? x.deadlineAt : undefined,
    timedOut: x.reason === 'timeout',
  };
}

/** @param {ReturnType<typeof row>} item @param {number} width @param {number} now @param {Theme} theme @param {Layout} layout */
function draw({ text, note, start, end, deadline, timedOut }, width, now, theme, { cell, elapsed }) {
  const retry = note === 'retry';
  const icon = retry ? theme.fg('warning', '! ') : timedOut ? theme.fg('warning', '◷ ')
    : note === 'wake pending' ? theme.fg('thinkingHigh', '◉ ') : theme.fg('accent', '▶ ');
  const clock = width < 11 ? '' : elapsed((end ?? now) - start).padStart(6);
  const room = width - 10 - clock.length;
  const left = deadline ? elapsed(deadline - now + 999) : '';
  const limit = left && left.length + 7 <= room ? left + ' left  ' : '';
  const detail = note && (retry || width >= 30) && note.length + 2 + limit.length <= room ? note + '  ' : '';
  const tail = detail + limit + clock;
  return truncateToWidth(icon + theme.fg('text', cell(text, Math.max(1, width - 2 - visibleWidth(tail)))) + theme.fg('dim', tail), width);
}

/** @param {ExtensionAPI} pi @param {ExtensionContext['ui']} screen @param {Layout} layout */
function roster(pi, screen, layout) {
  const view = layout.activity(pi, screen);
  let previous = '';
  /** @param {readonly Job[]} jobs */
  function update(jobs) {
    const count = jobs.length;
    if (!count && !previous) return;
    const rows = jobs.slice(0, layout.maxRows).map(row);
    // Pending deliveries stay visible but don't need a running clock.
    const timed = jobs.some(x => x.state !== 'finished');
    const key = count ? JSON.stringify([count, timed, rows]) : '';
    if (key === previous) return;
    previous = key;
    view.update('background', count ? [{ name: 'job', count, timed,
      render: (width, limit, now, theme) => rows.slice(0, limit).map(r => draw(r, width, now, theme, layout)),
    }] : []);
  }
  return { update, release: view.release };
}
exports.roster = roster;
