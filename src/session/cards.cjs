"use strict";
/** @import { Snapshot } from './info.ts' */

/** @param {typeof import('@earendil-works/pi-tui')} tui @param {import('../shared/activity.ts').Display} display */
module.exports = function sessionCards({ Text }, display) {
  const { elapsed, short, money, card, clean, clipped, digits, plain, single } = display;
  /** @param {unknown} value @returns {value is number} */
  const valid = (value) => typeof value === 'number' && Number.isFinite(value) && value >= 0;
  /** @param {number | null} s */
  const duration = (s) => valid(s) ? elapsed(s * 1000) : '—';
  /** @param {Snapshot['usage']['sinceInput']} scope */
  function cost(scope) {
    const direct = scope?.direct.costUsd, child = scope?.subagents?.costUsd;
    if (!valid(direct) || (scope?.subagents && !valid(child))) return '—';
    return money(direct + (child ?? 0));
  }

  const compactCard = card('Compaction', (text, theme, expanded, args) => {
    if (!text.startsWith('Compaction requested')) throw Error();
    const title = theme.fg('accent', '↗ ') + theme.fg('muted', 'Compaction requested');
    const instructions = expanded && plain(args.instructions).slice(0, 4096);
    return instructions ? new Text(title + '\n' + instructions, 0, 0) : single(title);
  });

  const sessionCard = card('Session', (text, theme, expanded) => {
    /** @type {Snapshot} */ const { model, time, context, usage, compactions } = JSON.parse(text);
    const { used, window } = context;
    const pct = valid(used) && valid(window) && window > 0 ? 100 * used / window : undefined;
    const percent = pct == null ? '—' : `${Math.round(pct)}%`;
    const paint = theme.fg.bind(theme);
    const title = paint('accent', '◆ Session  ') + paint('text', clean(model.id) || '—') + paint('dim', ` · ${clean(model.thinking) || '—'} · ${duration(time.sessionDurationSeconds)}`);
    /** @param {string} name */
    const label = (name) => paint('muted', '  ' + name.padEnd(9));
    if (!expanded) {
      const color = pct == null ? 'dim' : pct >= 90 ? 'error' : pct >= 75 ? 'warning' : 'accent';
      const filled = Math.min(8, Math.round((pct ?? 0) * 0.08));
      const bar = paint(color, '▰'.repeat(filled)) + paint('dim', '·'.repeat(8 - filled)) + ' ';
      /** @param {number | null} n */
      const tokens = (n) => valid(n) ? short(n) : '—';
      const stats = paint(color, percent) + ` · ${tokens(used)} / ${tokens(window)}`;
      const cuts = paint('dim', ` · ${digits(compactions.count)} compaction${compactions.count === 1 ? '' : 's'}`);
      const since = cost(usage.sinceInput), total = cost(usage.session);
      return clipped(w => [
        title,
        label('Context') + (w >= 58 && pct != null ? bar : '') + stats + (w >= 50 ? cuts : ''),
        label('Cost') + (w < 46 ? total + paint('dim', ' session') : since + paint('dim', ' since input · ') + total + paint('dim', ' session')),
      ]);
    }
    const { last } = compactions;
    const rows = [title, label('Provider') + (clean(model.provider) || '—'),
      label('Local') + [clean(time.local), clean(time.timezone)].join(' '), label('UTC') + clean(time.utc),
      label('Started') + (clean(time.sessionStartedAt) || '—'),
      label('Input') + (clean(time.lastUserInputAt) || '—') + (valid(time.sinceUserInputSeconds) ? ` · ${duration(time.sinceUserInputSeconds)} ago` : ''),
      label('Context') + `${digits(used)} / ${digits(window)} · ${percent} · ${digits(context.remaining)} remaining`,
      label('Compact') + (context.autoCompaction ? `above ${digits(context.threshold)} · ${digits(context.reserve)} reserved` : 'automatic off'),
      label('Cuts') + digits(compactions.count) + (last ? ` · last ${clean(last.timestamp) || '—'} · ${digits(last.tokensBefore)} tokens before` : '')];
    /** @param {string} name @param {string[]} values @param {string} price */
    const columns = (name, values, price) => '  ' + name + values.map(n => n.padStart(11)).join(' ') + ' ' + price.padStart(10);
    const table = [paint('muted', columns('Direct'.padEnd(11), ['Input', 'Output', 'Cache read', 'Cache write'], 'Cost'))];
    /** @type {string[]} */ const narrow = [];
    /** @param {string} name @param {Snapshot['usage']['lastInference']} [value] */
    function add(name, value) {
      const values = [value?.input, value?.output, value?.cacheRead, value?.cacheWrite].map(digits);
      const price = money(value?.costUsd);
      table.push(columns(paint('accent', name.padEnd(11)), values, price));
      narrow.push('  ' + paint('accent', name) + ' · ' + price, `    In ${values[0]} · Out ${values[1]}`, `    Read ${values[2]} · Write ${values[3]}`);
    }
    add('Last reply', usage.lastInference);
    add('Since input', usage.sinceInput?.direct);
    if (usage.sinceInput?.subagents) add('↳ Agents', usage.sinceInput.subagents);
    add('Session', usage.session.direct);
    if (usage.session.subagents) add('↳ Agents', usage.session.subagents);
    const block = new Text('', 0, 0);
    /** @type {boolean | undefined} */ let wide;
    return { invalidate: () => block.invalidate(), render(/** @type {number} */ w) {
      if (wide !== (w >= 76)) {
        wide = w >= 76;
        block.setText([...rows, '', ...(wide ? table : narrow)].join('\n'));
      }
      return block.render(w);
    } };
  });

  return { compactCard, sessionCard };
};
