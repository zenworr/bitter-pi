const { shortId } = require('./render.cjs');
const { stripTerminalSequences, truncateToWidth, visibleWidth } = require('./host.cjs');
/** @typedef {typeof import('../shared/activity.ts')} Layout */
/** @import { ExtensionAPI, ExtensionContext, Theme } from '@earendil-works/pi-coding-agent' */
/** @import { BackgroundItemSummary, Item } from './types.ts' */
/** @import { Section } from '../shared/activity.ts' */

/** @param {Item} x @param {Map<string, Item>} records */
function row(x, records) {
  const job = x.kind === 'job';
  const link = job && x.link ? records.get(x.link) : undefined;
  const watch = !job ? x : link?.kind === 'watch' && (link.state === 'waiting' || link.state === 'ready') ? link : undefined;
  const label = x.label || watch?.label || (job ? shortId(x.id) || 'Background job' : x.source);
  const timeout = watch?.jobId && !watch.unanswered && !job ? 'job timed out' : 'watch timed out';
  const note = watch?.deliveryError ? 'retry' : watch?.state === 'ready' ? (watch.outcome === 'timeout' ? timeout : 'pending')
    : job && x.state !== 'running' ? x.state : watch?.interval ? 'every ' + watch.interval + 's'
    : watch?.state === 'waiting' ? 'on exit' : '';
  return { job, text: stripTerminalSequences(label.slice(0, 512)).replace(/[\s\p{Cc}\p{Bidi_Control}]+/gu, ' ').trim(),
    start: x.startedAt, note, deadline: job && (x.state === 'running' || x.state === 'starting') ? x.deadlineAt : undefined,
    watchDeadline: watch?.state === 'waiting' ? watch.deadlineAt : undefined };
}

/** @param {ReturnType<typeof row>} item @param {number} width @param {number} now @param {Theme} theme @param {Layout} layout */
function draw({job, text, note, start, deadline, watchDeadline}, width, now, theme, {cell, elapsed}) {
  const warning = note === 'retry' || note.endsWith('timed out');
  const icon = warning ? theme.fg('warning', '! ') : job ? theme.fg('accent', '▶ ') : theme.fg('thinkingHigh', '◉ ');
  const clock = width < 11 ? '' : elapsed(now - start).padStart(6);
  const room = width - 10 - clock.length;
  // The exit wake may give up independently of the process. Never merge the two clocks.
  const j = deadline ? elapsed(deadline - now + 999) : '';
  const w = watchDeadline ? elapsed(watchDeadline - now + 999) : '';
  let limits = (j ? 'job ' + j + ' left  ' : '') + (w ? (job ? 'watch ' : '') + w + ' left  ' : '');
  if (limits.length > room) limits = (j ? 'J' + j + ' ' : '') + (w ? 'W' + w + ' ' : '');
  if (limits.length > room || (warning && limits.length + note.length + 2 > room)) limits = '';
  const detail = note && (warning || width >= 30) && note.length + 2 + limits.length <= room ? note + '  ' : '';
  const tail = detail + limits + clock;
  return truncateToWidth(icon + theme.fg('text', cell(text, Math.max(1, width - 2 - visibleWidth(tail)))) + theme.fg('dim', tail), width);
}

/** @param {ExtensionAPI} pi @param {ExtensionContext['ui']} screen @param {Map<string, Item>} records @param {Layout} layout */
function roster(pi, screen, records, layout) {
  const view = layout.activity(pi, screen);
  let previous = '';
  /** @param {readonly BackgroundItemSummary[]} items */
  function update(items) {
    if (!items.length && !previous) return;
    /** @type {ReturnType<typeof row>[][]} */ const groups = [[], []];
    const counts = [0, 0];
    for (const { id } of items) {
      const x = records.get(id);
      if (!x) continue;
      if (x.kind === 'watch' && x.jobId) {
        const j = records.get(x.jobId);
        if (j?.kind === 'job' && j.state !== 'finished') continue;
      }
      const i = x.kind === 'job' ? 0 : 1;
      if (counts[i]++ < layout.maxRows) groups[i].push(row(x, records));
    }
    // Sample starts and stops need not redraw a visually unchanged roster.
    const key = items.length ? JSON.stringify([counts, groups]) : '';
    if (key === previous) return;
    previous = key;
    /** @type {Section[]} */ const sections = [];
    groups.forEach((rows, i) => {
      if (rows.length) sections.push({ name: i ? 'watch' : 'job', count: counts[i], timed: true,
        render: (width, limit, now, theme) => rows.slice(0, limit).map(r => draw(r, width, now, theme, layout)) });
    });
    view.update('background', sections);
  }
  return { update, release: view.release };
}
exports.roster = roster;
