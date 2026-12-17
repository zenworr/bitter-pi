"use strict";
/** @import { Theme, ToolRenderers } from '@earendil-works/pi-coding-agent' */
/** @typedef {{
  status: string, alias?: string, handle?: string, error?: string, result?: string,
  usage?: { totalTokens: number }, limit?: string,
  timedOut?: boolean, partial?: boolean, settling?: boolean, alreadyRead?: boolean,
}} Row */

/** @param {typeof import('@earendil-works/pi-tui')} tui @param {import('../shared/activity.ts').Display} display */
module.exports = function agentCards({ truncateToWidth, wrapTextWithAnsi }, display) {
  const { cell, elapsed, short, plain: clean } = display;
  // Priority also determines which outcome survives clipping a mixed batch.
  const marks = /** @type {const} */ ({
    error: ['error', '✗'], aborted: ['warning', '◷'], stopped: ['muted', '○'], partial: ['warning', '◐'],
    settling: ['warning', '◌'], running: ['accent', '▶'], queued: ['muted', '○'], completed: ['success', '✓'],
    steered: ['success', '✓'], read: ['dim', '✓'], sent: ['success', '✓'], unknown: ['dim', '?'],
  });
  /** @typedef {keyof typeof marks} Status */
  const order = /** @type {Status[]} */ (Object.keys(marks));
  /** @param {unknown} s @returns {Status} */
  const statusOf = (s) => typeof s === 'string' && Object.hasOwn(marks, s) ? /** @type {Status} */ (s) : 'unknown';

  // Pi only forwards content + details. The report already ends in the error/answer:
  // store its UTF-16 length, never another copy. Batch storage is independent of size.
  /** @param {Row | Row[]} data @param {string} [name] */
  function cardDetails(data, name) {
    if (Array.isArray(data) && data.length === 1) data = data[0];
    if (Array.isArray(data)) {
      /** @type {Partial<Record<Status, number>>} */ const counts = {};
      let timedOut, partial;
      for (const r of data) {
        const success = r.status === 'completed' || r.status === 'steered';
        const status = r.settling ? 'settling' : success && r.alreadyRead && !r.result ? 'read' : statusOf(r.status);
        counts[status] = (counts[status] ?? 0) + 1;
        if (r.timedOut) timedOut = true;
        if (r.partial && r.result) partial = true;
      }
      return { counts, timedOut, partial };
    }
    const { status, alias, handle, partial, alreadyRead, settling, timedOut, error, result } = data;
    const preview = (error?.length || 0) + (error && result ? 1 : 0) + (result?.length || 0);
    name ??= alias ?? handle;
    return { status: statusOf(status), name: typeof name === 'string' ? name.slice(0, 80) : undefined,
      partial, alreadyRead, settling, timedOut, preview: preview || undefined,
      tokens: data.usage?.totalTokens, limit: data.limit };
  }

  /** @typedef {'agent' | 'result' | 'stop' | 'steer'} Kind */
  /** @typedef {Record<string, unknown>} Args */
  /** @type {string[]} */ const blank = [];
  const empty = { invalidate() {}, render: () => blank };
  /** @param {unknown} s */
  const line = (s) => typeof s === 'string' ? clean(s.slice(0, 320)).replace(/\s+/gu, ' ').trim() : '';
  // Budget the report header separately so a huge description cannot bury the answer.
  /** @param {Theme} theme @param {string} text @param {number} size */
  function expanded(theme, text, size) {
    const start = size ? text.length - size : 0;
    const header = start ? clean(text.slice(0, Math.min(512, start))).trimEnd() : '';
    const output = clean(text.slice(start, start + 4096)) + (text.length - start > 4096 ? '…' : '');
    return (header ? theme.fg('muted', header + (start > 512 ? '…' : '')) + '\n' : '') + theme.fg('toolOutput', output);
  }
  /** @param {Args} a */
  const waiting = (a) => a.agent_id != null && (a.wait === 'any' || a.wait === 'all' || a.wait === true);
  /** @param {Kind} kind @param {Args} a */
  function title(kind, a) {
    if (kind === 'agent') return a.resume ? 'Resume' : 'Agent';
    if (kind !== 'result') return kind === 'stop' ? 'Stop' : 'Steer';
    return a.agent_id == null ? 'Agents' : waiting(a) ? a.wait === 'any' ? 'Wait any' : 'Wait all' : 'Result';
  }
  /** @param {Args} a */
  function target(a) {
    if (Array.isArray(a.agent_id)) return `${a.agent_id.length} agent${a.agent_id.length === 1 ? '' : 's'}`;
    const name = line(a.agent_id ?? a.resume ?? a.name ?? a.subagent_type);
    return name && (/^[\da-f]{8}-[\da-f]{4}-/i.test(name) ? name : '@' + name);
  }

  // No independent ticker. Only an executing wait consults the clock on a natural redraw.
  /** @param {Theme} theme @param {string} heading @param {string} [body] @param {string} [time] @param {number} [start] @param {number} [timeout] */
  function card(theme, heading, body = '', time = '', start, timeout) {
    let columns = -1, previous = -1;
    /** @type {string[] | undefined} */ let lines;
    return {
      invalidate() { lines = undefined; },
      render(/** @type {number} */ width) {
        let second = 0;
        if (start != null) {
          const ms = Math.max(0, Date.now() - start);
          second = timeout == null ? Math.floor(ms / 1000) : Math.max(0, Math.ceil((timeout - ms) / 1000));
        }
        if (lines && width === columns && previous === second) return lines;
        columns = width; previous = second;
        const clock = start == null ? time : elapsed(second * 1000) + (timeout == null ? '' : ' left');
        const space = width - clock.length - 2;
        lines = [clock && space >= (start == null ? 18 : 6) ? cell(heading, space) + theme.fg('dim', '  ' + clock)
          : truncateToWidth(heading, width, width < 4 ? '' : '…')];
        if (body && width > 2) {
          const rows = wrapTextWithAnsi(body, width - 2);
          for (const row of rows.slice(0, 36)) lines.push('  ' + truncateToWidth(row, width - 2, '…'));
          if (rows.length > 36) lines.push(theme.fg('dim', '  …'));
        }
        return lines;
      },
    };
  }

  /** @param {Kind} kind @returns {ToolRenderers} */
  function renderers(kind) {
    return {
      renderShell: 'self',
      // Pi composes both slots on updates and replay. Only one owns the header.
      renderCall(input, theme, ctx) {
        if (!ctx.isPartial) return empty;
        const a = /** @type {Args} */ (input ?? {});
        const wait = kind === 'result' && waiting(a);
        const start = (wait || kind === 'agent') && ctx.executionStarted ? ctx.state.waitStart ??= Date.now() : undefined;
        const limit = wait && typeof a.timeout_ms === 'number' && Number.isFinite(a.timeout_ms) ? a.timeout_ms : undefined;
        const who = target(a), description = kind === 'agent' && line(a.description);
        const heading = [theme.fg('dim', '…') + ' ' + theme.fg('toolTitle', title(kind, a)),
          who && theme.fg('accent', who), description && theme.fg('muted', description)].filter(Boolean).join('  ');
        const budget = kind === 'agent' && typeof a.max_minutes === 'number' && a.max_minutes > 0
          ? theme.fg('dim', ' · wrap-up after ' + elapsed(Math.min(a.max_minutes * 60000, 2 ** 31 - 1))) : '';
        return card(theme, heading + budget, '', limit == null ? '' : 'limit ' + elapsed(limit), start, limit);
      },
      renderResult(result, options, theme, ctx) {
        if (options.isPartial) return empty;
        const a = /** @type {Args} */ (ctx.args ?? {});
        const d = result.details ?? {};
        const first = result.content?.[0];
        const raw = first?.type === 'text' && typeof first.text === 'string' ? first.text : '';
        const text = ctx.isError && display.validation(raw) ? 'Invalid arguments' : raw;
        const batch = d.counts ? order.filter(k => Number.isSafeInteger(d.counts[k]) && d.counts[k] > 0) : undefined;
        const status = ctx.isError ? 'error' : batch ? batch[0] ?? 'read' : statusOf(d.status);
        const size = !batch && Number.isSafeInteger(d.preview) && d.preview > 0 && d.preview <= text.length ? d.preview : 0;
        const [color, icon] = marks[d.timedOut ? 'aborted' : d.partial && status === 'completed' ? 'partial' : status];
        const fields = [theme.fg(color, icon) + ' ' + theme.fg('toolTitle', title(kind, a))];
        if (d.timedOut) fields.push(theme.fg('warning', waiting(a) ? 'timed out' : 'wait timed out'));
        if (batch) {
          for (const k of batch) fields.push(theme.fg(marks[k][0], `${d.counts[k]} ${k}`));
          if (d.partial) fields.push(theme.fg('warning', 'partial output'));
          if (!batch.length) fields.push(theme.fg('muted', 'No live or recent agents'));
        } else {
          const name = line(d.name), who = name ? '@' + name : target(a);
          const background = kind === 'agent' && text.startsWith('Agent ID: ');
          if (who) fields.push(theme.fg('accent', options.expanded ? who : truncateToWidth(who, 22, '…')));
          const outcome = status === 'steered' ? 'wrapped up' : status === 'aborted' ? 'limit reached' : status;
          const labels = [background && (d.detached ? 'detached' : 'background'), status !== 'unknown' && outcome,
            (d.limit === 'time' || d.limit === 'turns') && d.limit, d.settling && 'settling',
            d.partial && 'partial', d.alreadyRead && 'already read'].filter(Boolean);
          if (labels.length) fields.push(theme.fg(color, labels.join(' · ')));
          const description = kind === 'agent' && (background || !size) && line(a.description);
          if (description) fields.push(theme.fg('muted', description));
          if (Number.isSafeInteger(d.tokens) && d.tokens > 0) fields.push(theme.fg('dim', short(d.tokens) + ' tok lifetime'));
          if (background && typeof a.max_minutes === 'number' && a.max_minutes > 0)
            fields.push(theme.fg('dim', 'wrap-up after ' + elapsed(Math.min(a.max_minutes * 60000, 2 ** 31 - 1))));
          if (!options.expanded) {
            const legacy = !d.status && !Array.isArray(a.agent_id);
            const start = text.length - size;
            const preview = size ? line(text.slice(start, start + 320)) : legacy ? line(text) : '';
            if (preview) fields.push(theme.fg('toolOutput', preview + (size > 320 ? '…' : '')));
          }
        }
        const body = options.expanded && text ? expanded(theme, text, size) : '';
        const time = ctx.durationMs != null && ctx.durationMs >= 1000 && Number.isFinite(ctx.durationMs) ? elapsed(ctx.durationMs) : '';
        return card(theme, fields.join('  '), body, time);
      },
    };
  }

  const cards = { agent: renderers('agent'), result: renderers('result'), stop: renderers('stop'), steer: renderers('steer') };

  return { cards, cardDetails };
};
