import type { Snapshot } from './info.ts';

import { Text, truncateToWidth, visibleWidth, wrapTextWithAnsi } from '@earendil-works/pi-tui';
import { disclosure } from '../shared/display.ts';
import { elapsed, short, money, card, clean, clipped, digits, single } from '../shared/display.ts';
const valid = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value) && value >= 0;
const duration = (s: number | null) => valid(s) ? elapsed(s * 1000) : '—';
type Scope = Snapshot['usage']['sinceInput'];
function total(scope: Scope, key: keyof Snapshot['usage']['session']['direct']) {
  const direct = scope?.direct[key], agents = scope?.subagents;
  if (!valid(direct)) return null;
  if (!agents) return direct;
  return valid(agents[key]) ? direct + agents[key] : null;
}

const compactCard = card('Compaction', (text, theme) => {
  if (!text.startsWith('Compaction requested')) throw Error();
  return single(theme.fg('accent', '↗ ') + theme.fg('muted', 'Compaction requested'));
});

const sessionCard = card('Session', (text, theme, expanded) => {
  const { model, time, context, usage, compactions }: Snapshot = JSON.parse(text);
  const { used, window } = context;
  const pct = valid(used) && valid(window) && window > 0 ? 100 * used / window : undefined;
  const percent = pct == null ? '—' : `${Math.round(pct)}%`;
  const paint = theme.fg.bind(theme);
  const head = disclosure(theme, expanded) + paint('accent', '◆ Session  ');
  const id = paint('text', clean(model.id) || '—');
  const modelName = id + paint('dim', ` · ${clean(model.thinking) || '—'}`);
  const age = duration(time.sessionDurationSeconds);
  const { sinceInput, session } = usage;
  const label = (name: string) => paint('muted', '  ' + name.padEnd(9));
  if (!expanded) {
    const color = pct == null ? 'dim' : pct >= 90 ? 'error' : pct >= 75 ? 'warning' : 'accent';
    const filled = Math.min(8, Math.round((pct ?? 0) * 0.08));
    const bar = paint(color, '▰'.repeat(filled)) + paint('dim', '·'.repeat(8 - filled)) + ' ';
    const tokens = (n: number | null) => valid(n) ? short(n) : '—';
    const stats = pct == null ? `${valid(used) ? tokens(used) : 'unknown'} / ${valid(window) ? tokens(window) : 'unknown'}`
      : paint(color, percent) + ` · ${tokens(used)} / ${tokens(window)}`;
    const cuts = paint('dim', ` · ${digits(compactions.count)} compaction${compactions.count === 1 ? '' : 's'}`);
    const since = money(total(sinceInput, 'costUsd')), all = money(total(session, 'costUsd'));
    const cost = label('Est. USD'), sessionOnly = all + paint('dim', ' session');
    const both = cost + since + paint('dim', ' since input · ') + sessionOnly;
    const agents = session.subagents ? paint('dim', ' incl. agents') : '';
    return clipped(w => {
      const room = w - visibleWidth(head) - age.length;
      const name = room >= 8 ? (visibleWidth(modelName) <= room - 3 ? modelName : truncateToWidth(id, room - 3, '…')) : '';
      const estimate = visibleWidth(both) <= w ? both : cost + sessionOnly;
      return [
        head + (name && name + paint('dim', ' · ')) + (room >= 0 ? paint('dim', age) : ''),
        label('Context') + (w >= 58 && pct != null ? bar : '') + stats + (w >= 50 ? cuts : ''),
        estimate + (agents && visibleWidth(estimate + agents) <= w ? agents : ''),
      ];
    });
  }
  // Continue long values under their column. Very narrow cards wrap normally.
  const row = (prefix: string, value: string) => (w: number) => {
    const indent = visibleWidth(prefix);
    return prefix + (w < 40 ? value : wrapTextWithAnsi(value, w - indent).join('\n' + ' '.repeat(indent)));
  };
  const field = (name: string, value: string) => row(paint('muted', '  ' + name.padEnd(13)), value);
  const { last } = compactions;
  const rows = [row(head, modelName + paint('dim', ` · ${age}`)), field('Provider', clean(model.provider) || '—'),
    field('Local time', [clean(time.local), clean(time.timezone)].join(' ')), field('UTC', clean(time.utc)),
    field('Started', clean(time.sessionStartedAt) || '—'),
    field('Last input', (clean(time.lastUserInputAt) || '—') + (valid(time.sinceUserInputSeconds) ? ` · ${duration(time.sinceUserInputSeconds)} ago` : '')),
    field('Context', `${digits(used)} / ${digits(window)} · ${percent} · ${digits(context.remaining)} remaining`),
    field('Auto-compact', context.autoCompaction ? `above ${digits(context.threshold)} tokens · ${digits(context.reserve)} reserved` : 'off'),
    ...(valid(context.keepRecentTokens) ? [field('Recent msgs', `target: ${digits(context.keepRecentTokens)} tokens in addition to the summary`)] : []),
    field('Compactions', digits(compactions.count) + (last ? ` · last ${clean(last.timestamp) || '—'} · ${digits(last.tokensBefore)} tokens before` : ''))];
  const columns = (name: string, values: string[], price: string) => '  ' + name + values.map(n => n.padStart(11)).join(' ') + ' ' + price.padStart(10);
  const table = [paint('muted', columns('Usage'.padEnd(11), ['Input', 'Output', 'Cache read', 'Cache write'], 'Est. USD'))];
  const narrow: string[] = [];
  function add(name: string, value?: Snapshot['usage']['lastInference']) {
    const values = [value?.input, value?.output, value?.cacheRead, value?.cacheWrite].map(digits);
    const price = money(value?.costUsd);
    table.push(columns(paint('accent', name.padEnd(11)), values, price));
    narrow.push('  ' + paint('accent', name) + ' · ' + price,
      ...[`Input ${values[0]} · Output ${values[1]}`, `Cache ${values[2]} read · ${values[3]} write`].map(s => (name.startsWith(' ') ? '      ' : '    ') + s));
  }
  function group(name: string, scope: Scope) {
    if (!scope?.subagents) return add(name, scope?.direct);
    add(name, { input: total(scope, 'input'), output: total(scope, 'output'), cacheRead: total(scope, 'cacheRead'),
      cacheWrite: total(scope, 'cacheWrite'), costUsd: total(scope, 'costUsd') });
    add('  ↳ Direct', scope.direct);
    add('  ↳ Agents', scope.subagents);
  }
  add('Last reply', usage.lastInference);
  group('Since input', sinceInput);
  group('Session', session);
  const note = paint('dim', '  Pi estimates in USD · — means unknown');
  const block = new Text('', 0, 0);
  let width: number | undefined;
  return { invalidate: () => block.invalidate(), render(w: number) {
    if (w < 2) return [];
    if (width !== w) {
      width = w;
      block.setText([...rows.map(draw => draw(w)), '', ...(w >= 76 ? table : narrow), note].join('\n'));
    }
    return block.render(w);
  } };
});

export { compactCard, sessionCard };
