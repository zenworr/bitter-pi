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
  const label = x.label || watch?.label || (job ? 'Background job' : x.source);
  const note = watch?.deliveryError ? 'retry' : watch?.state === 'ready' ? (watch.outcome === 'timeout' ? 'watch timed out' : 'pending')
    : job && x.state !== 'running' ? x.state : watch?.interval ? 'every ' + watch.interval + 's'
    : watch?.state === 'waiting' ? 'on exit' : '';
  return { job, text: stripTerminalSequences(label.slice(0, 512)).replace(/[\s\p{Cc}]+/gu, ' '),
    start: x.startedAt, deadline: x.deadlineAt, note };
}

/** @param {ReturnType<typeof row>} item @param {number} width @param {number} now @param {Theme} theme @param {Layout} layout */
function draw({job, text, note, start, deadline}, width, now, theme, {cell, elapsed}) {
  const icon = note === 'retry' || note === 'watch timed out' ? theme.fg('warning', '! ') : job ? theme.fg('accent', '▶ ') : theme.fg('thinkingHigh', '◉ ');
  const clock = width < 11 ? '' : elapsed(now - start).padStart(6);
  const limit = deadline && width >= 58 ? elapsed(deadline - now) + ' left  ' : '';
  const detail = width >= 30 && note ? note + '  ' : '';
  const tail = detail + limit + clock;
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
