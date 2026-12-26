'use strict';
const { shortId } = require('../shared/display.cjs');
const { stateLabel } = require('./render.cjs');
const { stripTerminalSequences, truncateToWidth, visibleWidth } = require('./host.cjs');
/** @typedef {typeof import('../shared/activity.ts')} Layout */
/** @import { ExtensionAPI, ExtensionContext, Theme } from '@earendil-works/pi-coding-agent' */
/** @import { Job } from './types.ts' */

/** @param {Job} x */
function row(x) {
  const text = stripTerminalSequences((x.label || '').slice(0, 512)).replace(/[\s\p{Cc}\p{Bidi_Control}]+/gu, ' ').trim();
  const note = x.wake === 'pending' ? 'notice pending'
    : x.state !== 'running' ? stateLabel(x.state) : x.wake === 'enabled' ? 'will notify' : '';
  return {
    text: text || shortId(x.id) || 'Background job', note, start: x.startedAt ?? x.createdAt, end: x.endedAt,
    deadline: x.state === 'running' || x.state === 'starting' ? x.deadlineAt : undefined,
    timedOut: x.reason === 'timeout',
  };
}

/** @param {ReturnType<typeof row>} item @param {number} width @param {number} now @param {Theme} theme @param {Layout} layout */
function draw({ text, note, start, end, deadline, timedOut }, width, now, theme, { cell, elapsed }) {
  const icon = timedOut ? theme.fg('warning', '◷ ')
    : note === 'notice pending' ? theme.fg('thinkingHigh', '◉ ') : theme.fg('accent', '▶ ');
  const clock = width < 11 ? '' : elapsed((end ?? now) - start).padStart(6);
  const room = width - 10 - clock.length;
  const left = deadline ? elapsed(deadline - now + 999) : '';
  const limit = left && left.length + 7 <= room ? left + ' left  ' : '';
  const detail = note && width >= 30 && note.length + 2 + limit.length <= room ? note + '  ' : '';
  const tail = clock ? ' ' + detail + limit + clock : '';
  return truncateToWidth(icon + theme.fg('text', cell(text, Math.max(1, width - 2 - visibleWidth(tail)))) + theme.fg('dim', tail), width);
}

/** @param {ExtensionAPI} pi @param {ExtensionContext['ui']} screen @param {Layout} layout */
function roster(pi, screen, layout) {
  const view = layout.activity(pi, screen);
  let previous = '';
  /** @param {readonly Job[] | Set<Job>} jobs @param {Set<Job>} [pending] */
  function update(jobs, pending) {
    const count = (jobs instanceof Set ? jobs.size : jobs.length) + (pending?.size ?? 0);
    if (!count && !previous) return;
    /** @type {ReturnType<typeof row>[]} */ const rows = [];
    let timed = false;
    for (const job of jobs) {
      if (rows.length < layout.maxRows) rows.push(row(job));
      if (job.state !== 'finished') timed = true;
      if (timed && rows.length === layout.maxRows) break;
    }
    // Pending deliveries fill spare rows but never need a clock.
    if (pending) for (const job of pending) {
      if (rows.length === layout.maxRows) break;
      rows.push(row(job));
    }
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
