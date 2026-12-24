import type { ExtensionAPI, Theme, ToolRenderers } from '@earendil-works/pi-coding-agent';
import { Container, Text, truncateToWidth, visibleWidth } from '@earendil-works/pi-tui';
import { clean, elapsed, plain, single } from './activity.ts';

const empty = { invalidate() {}, render: () => [] };
const label = (v: unknown) => (typeof v === 'string' ? clean(v.slice(0, 256)) : '');
const preview = (v: unknown) => (typeof v !== 'string' ? '' : v.length > 4096 ? plain(v.slice(0, 4096)) + '…' : plain(v));
const colors = { '✓': 'success', '↗': 'accent', '✗': 'error', '◷': 'warning', '○': 'muted', '↳': 'accent' } as const;
type Icon = keyof typeof colors;
type Row = Record<string, unknown>;
const header = (theme: Theme, icon: Icon, text: string) => theme.fg(colors[icon], icon + ' ') + theme.fg('muted', text);

// The same completion can arrive in a wait result or an automatic notification.
function mark(r: Row): Icon {
  const state = r.reason ?? r.state;
  if (state === 'timeout' || state === 'aborted') return '◷';
  if (state === 'cancelled' || state === 'stopped') return '○';
  if (r.error || r.exitCode || r.signal || state === 'signal' || state === 'error' || String(state).endsWith('_error'))
    return '✗';
  return '✓';
}
function outcome(r: Row) {
  const state = r.reason === 'exit' ? `exit ${r.exitCode}` : r.reason || r.state;
  return [
    label(r.name || r.label || r.kind || r.id),
    label(state).replaceAll('_', ' '),
    label(r.signal),
    r.settling && 'settling',
    r.truncated && 'truncated',
    r.outputIncomplete && 'incomplete',
  ]
    .filter(Boolean)
    .join(' · ');
}
function details(r: Row) {
  return [
    label(r.id),
    r.invocation && `run ${r.invocation}`,
    r.notice && `notice ${label(r.notice)}`,
    r.bytes != null && `${r.bytes} B`,
  ]
    .filter(Boolean)
    .join(' · ');
}
function earlier(r?: Row) {
  const answers = r?.earlierAnswers as string[] | undefined;
  return answers?.map((text, i) => `Earlier answer ${i + 1}: ${preview(text)}`).join('\n');
}
function message(m: Row, expanded: boolean, theme: Theme, sender?: string) {
  const r = m.completion as Row | undefined;
  const from = label(m.from);
  const title = r ? header(theme, mark(r), outcome(r)) : header(theme, '↳', `Message from ${label(sender) || from}`);
  if (!expanded) return title;
  return [
    title,
    theme.fg('dim', details({ id: from, invocation: m.invocation })),
    plain(m.input ?? r?.result ?? r?.output),
    plain(r?.error),
    plain(r?.outputFileError),
    earlier(r),
  ]
    .filter(Boolean)
    .join('\n');
}
type Mail = { content: string; names?: (string | undefined)[] };
function mailCard({ content, names }: Mail, expanded: boolean, theme: Theme) {
  try {
    const rows = content.split('\n').map(line => JSON.parse(line));
    if (expanded) return new Text(rows.map((row, i) => message(row, true, theme, names?.[i])).join('\n\n'), 0, 0);
    if (rows.length === 1) {
      const [row] = rows;
      if (row.completion) return single(message(row, false, theme));
      return single(header(theme, '↳', `${label(names?.[0]) || label(row.from)}: ${label(row.input)}`));
    }
    const failures = rows.filter(row => mark(row.completion ?? {}) === '✗').length;
    const senders = names && [...new Set(names.map(label).filter(Boolean))].join(', ');
    const title = [`${rows.length} process messages`, failures && `${failures} failed`, senders].filter(Boolean).join(' · ');
    return single(header(theme, failures ? '✗' : '↳', title));
  } catch {
    return single(theme.fg('dim', label(content)));
  }
}
export function renderMail(pi: ExtensionAPI, type: string, pending: (key?: string) => Mail) {
  pi.registerMessageRenderer?.(type, (m, { expanded }, theme) => {
    // Pi creates this row at message_start, then replaces rebuilt mail in place at message_end.
    let content: typeof m.content, card: ReturnType<typeof mailCard>;
    return {
      invalidate() { card?.invalidate(); },
      render(width) {
        if (content !== m.content) {
          content = m.content;
          const data = m.details as { key?: string; names?: Mail['names'] } | undefined;
          card = mailCard(content ? { content: String(content), names: data?.names } : pending(data?.key), expanded, theme);
        }
        return card.render(width);
      },
    };
  });
}

function collected(value: Row, poll: boolean, expanded: boolean, theme: Theme, sender?: string) {
  if (value.message) return message(value.message as Row, expanded, theme, sender);
  if (value.event === 'closed') return header(theme, '○', 'Sender closed');
  const rows = (value.results ?? []) as Row[];
  const timeout = value.event === 'timeout';
  const parts: string[] = timeout && !poll ? ['Wait timed out'] : [];
  let icon: Icon = timeout && !poll ? '◷' : timeout || !rows.length ? '○' : '✓';
  if (rows.length === 1) {
    parts.push(outcome(rows[0]));
    if (!timeout) icon = mark(rows[0]);
  } else if (rows.length) {
    let done = 0,
      failed = 0,
      stopped = 0;
    for (const r of rows) {
      // A bounded stop can have a final receipt while late cleanup is still running.
      if (r.settling && r.completedAt == null) continue;
      if (['starting', 'running', 'queued', 'stopping', 'draining'].includes(String(r.state))) continue;
      done++;
      const symbol = mark(r);
      if (symbol === '✗') failed++;
      else if (symbol !== '✓') stopped++;
    }
    parts.push(`${done}/${rows.length} finished`);
    if (failed) {
      parts.push(`${failed} failed`);
      icon = '✗';
    }
    if (stopped) {
      parts.push(`${stopped} stopped`);
      if (icon === '✓') icon = '○';
    }
  } else if (value.count) parts.push(`${value.count} processes`);
  if (value.truncated) parts.push('summary only');
  const title = header(theme, icon, parts.join(' · ') || 'No message yet');
  if (!expanded) return title;
  let body = '', answers = '';
  for (const r of rows) {
    if (r.earlierAnswers) answers += '\n' + (rows.length > 1 ? details(r) + '\n' : '') + earlier(r);
    if (body.length > 4096) continue;
    body +=
      '\n' +
      [rows.length > 1 && outcome(r), details(r), r.error, r.outputFileError, r.outputFile, r.result, r.output]
        .filter(Boolean)
        .join('\n');
  }
  return title + preview(body || (value.details ? '\n' + value.details : '')) + answers;
}

// A rejection can echo a multiline prompt before the validation marker.
// Recognize it before taking a bounded preview of an ordinary diagnostic.
function failure(text: string) {
  if (/^(Validation failed for tool |Invalid arguments for tool )/.test(text)) return 'Invalid arguments';
  if (/^(Rejected\b|Failed:)/.test(text) || / failed validation$/m.test(text)) return '';
  return label(text.slice(0, 256).split(/[\r\n]/, 1)[0]);
}

// Clip the title first so the clock stays visible. Reuse unchanged Pi scrollback rows.
function timed(title: string, suffix: () => string) {
  let cache: { width: number; time: string; lines: string[] } | undefined;
  return {
    invalidate() { cache = undefined; },
    render(width: number) {
      const time = suffix();
      if (cache?.width === width && cache.time === time) return cache.lines;
      const prefix = truncateToWidth(title, width - visibleWidth(time), '…');
      const lines = [prefix + truncateToWidth(time, width, '…')];
      cache = { width, time, lines };
      return lines;
    },
  };
}

// Pi scrollback and replay carry text, not structuredContent. Decode once per
// result, and never repaint a long answer or a task prompt in a collapsed row.
export function processCard(
  name: 'agent_run' | 'job_run' | 'wait' | 'send' | 'stop',
  resolve?: (id: string) => string | undefined
): ToolRenderers {
  const title = { agent_run: 'Agent', job_run: 'Job', wait: 'Wait', send: 'Send', stop: 'Stop' }[name];
  return {
    renderShell: 'self',
    renderCall(input, theme, ctx) {
      const args = (input ?? {}) as Row;
      const expanded = ctx.expanded &&
        new Text(
          [
            theme.fg('toolTitle', name),
            ...Object.entries(args).map(([k, v]) => theme.fg('dim', label(k) + ': ') + preview(String(v))),
          ].join('\n'),
          0,
          0
        );
      if (name === 'wait' && ctx.isPartial && ctx.executionStarted) {
        // Pi repaints the component for its spinner. Resolve once, not on each frame or replay.
        const state = ctx.state;
        state.targets ??= [args.completionOf ?? args.messageFrom].flat()
          .map(id => typeof id === 'string' && (label(resolve?.(id)) || label(id)))
          .filter(Boolean).join(', ');
        const prefix = theme.fg('dim', '… ') + [title, state.targets].filter(Boolean).join(' · ');
        const timeout = Number(args.timeout_ms);
        if (timeout > 0) state.deadline ??= Date.now() + timeout;
        const row = state.deadline
          ? timed(prefix, () => ` · ${elapsed(Math.ceil((state.deadline - Date.now()) / 1000) * 1000)} left`)
          : single(prefix);
        if (!expanded) return row;
        const stack = new Container();
        stack.addChild(row);
        stack.addChild(expanded);
        return stack;
      }
      if (expanded) return expanded;
      if (!ctx.isPartial) return empty;
      return single(theme.fg('dim', '… ') + (label(args.label ?? args.description) || title));
    },
    renderResult(result, { expanded, isPartial }, theme, ctx) {
      if (isPartial) return empty;
      const block = result.content[0];
      const text = block?.type === 'text' ? block.text : '';
      const args = (ctx.args ?? {}) as Row;
      const state = ctx.state;
      // Pi keeps the same theme proxy when the palette changes.
      const palette = theme.colors;
      if (
        ctx.lastComponent &&
        state?.component === ctx.lastComponent &&
        state.text === text &&
        state.palette === palette &&
        state.expanded === expanded
      )
        return ctx.lastComponent;
      let summary, limit = '';
      if (!ctx.isError)
        try {
          const value = JSON.parse(text);
          const target = result.details?.name;
          if (name === 'wait') summary = collected(value, Number(args.timeout_ms) === 0, expanded, theme, target);
          else {
            const launch = name === 'agent_run' || name === 'job_run';
            const task = label(args.label ?? args.description) || title;
            const note = name === 'agent_run' ? args.notify === false && 'quiet' : args.notify && 'notify';
            const ms = name === 'agent_run' ? Number(args.max_minutes) * 60000 : Number(args.timeoutSeconds) * 1000;
            if (launch && ms) limit = theme.fg('muted', ` · ${elapsed(ms)} limit`);
            const line = launch
              ? [task, note, args.stdin && 'stdin', args.resume && `run ${value.invocation}`].filter(Boolean).join(' · ')
              : `${name === 'send' && args.input === null ? 'Closed stdin' : title} · ${label(target) || label(value.id)}`;
            summary = header(theme, launch ? '↗' : '✓', line) + (expanded ? limit + '\n' + details(value) : '');
          }
        } catch {
          /* Older or malformed results remain readable on expansion. */
        }
      if (name === 'wait' && ctx.isError && text === 'Wait interrupted by user steering.')
        return single(header(theme, '○', 'Wait interrupted'));
      if (!summary) {
        const reason = ctx.isError && !expanded && failure(text);
        summary = header(theme, '✗', [title + ' failed', reason].filter(Boolean).join(' · '));
        if (expanded) summary += '\n' + preview(text);
      }
      const component = expanded ? new Text(summary, 0, 0) : limit ? timed(summary, () => limit) : single(summary);
      if (state) Object.assign(state, { component, text, palette, expanded });
      return component;
    },
  };
}
