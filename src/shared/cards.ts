import type { ExtensionAPI, Theme, ToolRenderers } from '@earendil-works/pi-coding-agent';
import { Text } from '@earendil-works/pi-tui';
import { clean, plain, single } from './activity.ts';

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
  const state = r.reason === 'exit' ? `exit ${r.exitCode}` : r.signal || r.reason || r.state;
  return [
    label(r.name || r.label || r.kind || r.id),
    label(state).replaceAll('_', ' '),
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
function message(m: Row, expanded: boolean, theme: Theme) {
  const r = m.completion as Row | undefined;
  const from = label(m.from);
  const title = r ? header(theme, mark(r), outcome(r)) : header(theme, '↳', `Message from ${from}`);
  if (!expanded) return title;
  return [
    title,
    theme.fg('dim', details({ id: from, invocation: m.invocation })),
    plain(m.input ?? r?.result ?? r?.output),
    plain(r?.error),
    earlier(r),
  ]
    .filter(Boolean)
    .join('\n');
}
export function renderMail(pi: ExtensionAPI, type: string, content: (value: string, key?: string) => string) {
  pi.registerMessageRenderer?.(type, (m, { expanded }, theme) => {
    const raw = content(String(m.content), (m.details as { key?: string })?.key);
    try {
      const lines = raw.split('\n');
      if (expanded) return new Text(lines.map(line => message(JSON.parse(line), true, theme)).join('\n\n'), 0, 0);
      if (lines.length === 1) {
        const m = JSON.parse(raw);
        return single(m.completion ? message(m, false, theme) : header(theme, '↳', `${label(m.from)}: ${label(m.input)}`));
      }
      let failures = 0;
      for (const line of lines) if (mark(JSON.parse(line).completion ?? {}) === '✗') failures++;
      return single(
        header(theme, failures ? '✗' : '↳', `${lines.length} process messages` + (failures ? ` · ${failures} failed` : ''))
      );
    } catch {
      return single(theme.fg('dim', label(raw)));
    }
  });
}

function collected(value: Row, poll: boolean, expanded: boolean, theme: Theme) {
  if (value.message) return message(value.message as Row, expanded, theme);
  if (value.event === 'closed') return header(theme, '○', 'Sender closed');
  const rows = (value.results ?? []) as Row[];
  const timeout = value.event === 'timeout';
  const parts: string[] = timeout && !poll ? ['Wait timed out'] : [];
  let icon: Icon = !timeout ? '✓' : poll ? '○' : '◷';
  if (rows.length === 1) {
    parts.push(outcome(rows[0]));
    if (!timeout) icon = mark(rows[0]);
  } else if (rows.length) {
    let done = 0,
      failed = 0,
      stopped = 0;
    for (const r of rows) {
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

// Pi scrollback and replay carry text, not structuredContent. Decode once per
// result, and never repaint a long answer or a task prompt in a collapsed row.
export function processCard(name: 'agent_run' | 'job_run' | 'wait' | 'send' | 'stop'): ToolRenderers {
  const title = { agent_run: 'Agent', job_run: 'Job', wait: 'Wait', send: 'Send', stop: 'Stop' }[name];
  return {
    renderShell: 'self',
    renderCall(input, theme, ctx) {
      const args = (input ?? {}) as Row;
      if (ctx.expanded)
        return new Text(
          [
            theme.fg('toolTitle', name),
            ...Object.entries(args).map(([k, v]) => theme.fg('dim', label(k) + ': ') + preview(String(v))),
          ].join('\n'),
          0,
          0
        );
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
      let summary;
      if (!ctx.isError)
        try {
          const value = JSON.parse(text);
          if (name === 'wait') summary = collected(value, args.timeout_ms === 0, expanded, theme);
          else {
            const launch = name === 'agent_run' || name === 'job_run';
            const task = label(args.label ?? args.description) || title;
            const note = name === 'agent_run' ? args.notify === false && 'quiet' : args.notify && 'notify';
            const line = launch
              ? [task, note, args.stdin && 'stdin', args.resume && `run ${value.invocation}`].filter(Boolean).join(' · ')
              : `${name === 'send' && args.input === null ? 'Closed stdin' : title} · ${label(value.id)}`;
            summary = header(theme, launch ? '↗' : '✓', line) + (expanded ? '\n' + details(value) : '');
          }
        } catch {
          /* Older or malformed results remain readable on expansion. */
        }
      if (name === 'wait' && ctx.isError && text === 'Wait interrupted by user steering.')
        return single(header(theme, '○', 'Wait interrupted'));
      summary ??= header(theme, '✗', title + ' failed') + (expanded ? '\n' + preview(text) : '');
      const component = expanded ? new Text(summary, 0, 0) : single(summary);
      if (state) Object.assign(state, { component, text, palette, expanded });
      return component;
    },
  };
}
