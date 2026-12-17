"use strict";
/** @import { Theme } from '@earendil-works/pi-coding-agent' */
/** @import { Job, Settings } from './types.ts' */

/** @param {typeof import('@earendil-works/pi-tui')} tui @param {import('../shared/activity.ts').Display} display */
module.exports = function agentView(tui, display) {
  const { Text, stripTerminalSequences, truncateToWidth, visibleWidth } = tui;
  const { cell, elapsed, short } = display;
  /** @param {Job} job */
  const label = (job) => job.owner ? job.type : `@${job.alias ?? job.handle ?? job.type}`;
  /** @param {string} text */
  const line = (text) => stripTerminalSequences(text).replace(/[\s\p{Cc}\p{Bidi_Control}]+/gu, ' ');

  // Snapshot labels on fleet changes. Read only scalar statistics on the shared clock.
  /** @param {Job} job @param {Settings['widgetMode']} mode */
  function entry(job, mode) {
    const detail = mode === 'all' || (mode === 'background' && !!job.background);
    return { job, detail, name: line(label(job)), title: detail ? line(job.description.slice(0, 512)) : '',
      start: job.startedAt, queued: job.status === 'queued' };
  }
  /** @typedef {ReturnType<typeof entry>} Entry */

  /** @param {Entry} row @param {number} width @param {number} now @param {Theme} theme */
  function stats(row, width, now, theme) {
    const { job, start, queued } = row;
    if (queued) return theme.fg('dim', width >= 19 ? 'queued' : '');
    if (width < 11) return '';
    const time = theme.fg('dim', elapsed(now - start).padStart(width >= 38 ? 6 : 4));
    if (width < 22) return time;
    const wide = width >= 74;
    const pct = job.contextPercent;
    const context = pct === undefined ? '—' : Math.round(pct) + '%';
    const color = pct === undefined ? 'dim' : pct >= 90 ? 'error' : pct >= 75 ? 'warning' : 'accent';
    const filled = pct === undefined ? 0 : Math.max(0, Math.min(8, Math.round(pct * 0.08)));
    const bar = width >= 112 ? theme.fg(color, '▰'.repeat(filled)) + theme.fg('dim', '·'.repeat(8 - filled)) + ' ' : '';
    const fields = [bar + theme.fg(color, context.padStart(4)) + (wide ? theme.fg('dim', ' ctx') : ''), time];
    if (width >= 29) fields.unshift(theme.fg('muted', short(job.runTokens ?? 0).padStart(5)) + (wide ? theme.fg('dim', ' tok') : ''));
    if (width >= 38) {
      /** @param {number} n @param {string} unit @param {string} icon */
      const count = (n, unit, icon) => theme.fg('muted', short(n).padStart(3))
        + theme.fg('dim', wide ? ' ' + unit + (n === 1 ? ' ' : 's') : icon);
      fields.unshift(count(job.turns, 'turn', '↻'), count(job.runTools ?? 0, 'tool', '⚙'));
    }
    return fields.join(wide ? '  ' : ' ');
  }

  /** @param {Entry[]} rows @param {number} width @param {number} limit @param {number} now @param {Settings} settings @param {Theme} theme */
  function roster(rows, width, limit, now, settings, theme) {
    const shown = rows.slice(0, limit);
    const right = shown.map(row => row.detail ? stats(row, width, now, theme) : '');
    const gap = width >= 52 ? 2 : 1;
    const space = Math.max(1, width - 2 - gap - Math.max(0, ...right.map(visibleWidth)));
    const titles = width >= 52 && space >= 18;
    const names = Math.min(titles ? space - 10 : space, 22, Math.max(8, ...shown.map(r => visibleWidth(r.name))));
    const lines = shown.map(({ job, detail, name, title, queued }, i) => {
      const dot = queued ? theme.fg('dim', '○ ') : theme.fg('success', '● ');
      const prefix = job.owner && width >= 55 ? theme.fg('dim', '↳ ') : '';
      if (!detail) return truncateToWidth(dot + theme.bold(theme.fg('accent', name)), width);
      const size = width - 2 - visibleWidth(right[i]);
      const nameSize = titles ? names : Math.max(1, size - gap);
      let left = prefix + theme.bold(theme.fg('accent', cell(name, nameSize - (prefix ? 2 : 0))));
      if (titles) {
        const cost = settings.showCost && (job.ownUsage ?? job.usage)?.cost?.total;
        const price = cost ? (cost < 0.01 ? '<$0.01' : '~$' + cost.toFixed(2)) : '';
        const model = settings.showModel && job.model ? line(job.model.id) : '';
        const description = [price, model, title].filter(Boolean).join(' ');
        left += '  ' + theme.fg('text', cell(description, size - names - gap - 2));
      }
      return truncateToWidth(dot + left + ' '.repeat(gap) + right[i], width);
    });
    return lines;
  }

  // Keep the marker and name even when there isn't room for a complete stat.
  /** @param {string} names */
  function compact(names, title = '', stats = '', time = '') {
    const tails = [[stats, time].filter(Boolean).join('  '), time].filter(Boolean).map(s => '  ' + s);
    const reserve = title ? Math.min(visibleWidth(title), 8) + 2 : 0;
    const nameWidth = visibleWidth(names);
    let columns = -1;
    /** @type {string[] | undefined} */ let lines;
    return {
      invalidate() { lines = undefined; },
      render(/** @type {number} */ width) {
        if (lines && width === columns) return lines;
        const room = width - nameWidth;
        if (room <= 0) {
          lines = [truncateToWidth(names, width, width < 5 ? '' : '…', true)];
        } else {
          const tail = tails.find(s => visibleWidth(s) + reserve <= room) ?? '';
          const space = room - visibleWidth(tail);
          lines = [names + cell(title && space >= 5 ? '  ' + title : '', space) + tail];
        }
        columns = width;
        return lines;
      },
    };
  }

  /** @typedef {{
    id: string; name?: string; description: string; status: string; resultPreview?: string;
    runTools?: number; runTokens?: number; toolUses?: number; totalTokens?: number; durationMs?: number;
  }} Receipt */
  /** @param {import('@earendil-works/pi-coding-agent').ExtensionAPI} pi @param {string} noticeType */
  function registerNotices(pi, noticeType) {
    /** @typedef {Receipt & { others?: Receipt[]; lostWork?: boolean }} Notice */
    pi.registerMessageRenderer(noticeType, (message, { expanded }, theme) => {
      const first = /** @type {Notice | undefined} */ (message.details);
      if (!first || first.lostWork) {
        const marker = first?.lostWork ? theme.fg('warning', '○ ') : '';
        if (expanded) return new Text(marker + stripTerminalSequences(String(message.content)), 0, 0);
        if (!first) return compact(theme.fg('muted', 'Agent notification'));
        const work = [first, ...(first.others ?? [])].map(r => r.description).filter(Boolean);
        return compact(marker + line(work.length ? 'Interrupted: ' + work.join(' · ') : String(message.content)));
      }
      const all = [first, ...(first.others ?? [])];
      /** @param {Receipt} r */
      const label = (r) => line(r.name ? `@${r.name}` : r.description ?? '');
      // A steered wrap-up succeeded; aborted means a time or turn limit cut it short.
      /** @param {Receipt} receipt */
      const mark = ({ status }) => status === 'completed' || status === 'steered' ? '✓'
        : status === 'aborted' ? '◷' : status === 'stopped' ? '○' : '✗';
      const colors = /** @type {const} */ ({ '✗': 'error', '◷': 'warning', '○': 'muted', '✓': 'success' });
      /** @param {keyof typeof colors} symbol */
      const icon = (symbol) => theme.fg(colors[symbol], symbol);
      if (expanded) return new Text(all.map(r => [icon(mark(r)) + ' ' + theme.fg('accent', label(r)), theme.fg('muted', `${r.status} · ${r.id}`),
        r.name ? stripTerminalSequences(r.description) : undefined,
        stripTerminalSequences(r.resultPreview ?? '')].filter(Boolean).join('\n')).join('\n\n'), 0, 0);
      // Put incomplete agents first so a truncated row still names the one needing attention.
      const order = ['✗', '◷', '○', '✓'];
      const items = all.sort((a, b) => order.indexOf(mark(a)) - order.indexOf(mark(b)));
      const names = items.map(r => icon(mark(r)) + ' ' + theme.fg('accent', label(r))).join('  ');
      if (items.length > 1) return compact(names);

      // Older receipts carry cumulative counts across resumes, but duration is always per run.
      const lifetime = first.runTools == null && first.runTokens == null;
      const tools = lifetime ? first.toolUses : first.runTools;
      const tokens = lifetime ? first.totalTokens : first.runTokens;
      const counts = [tools != null && short(tools) + (tools === 1 ? ' tool' : ' tools'),
        tokens != null && short(tokens) + ' tok'].filter(Boolean).join('  ');
      const stats = counts && theme.fg('muted', counts + (lifetime ? ' (lifetime)' : ''));
      const time = first.durationMs != null && Number.isFinite(first.durationMs) ? theme.fg('dim', elapsed(first.durationMs)) : '';
      const title = first.name && first.description ? theme.fg('text', line(first.description).trim()) : '';
      return compact(names, title, stats, time);
    });
  }

  return { entry, label, line, registerNotices, roster };
};
