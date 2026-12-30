import { shortId, cell, elapsed, activity, maxRows } from '../shared/activity.ts';
import { stateLabel } from './render.ts';
import { stripTerminalSequences, truncateToWidth, visibleWidth } from '@earendil-works/pi-tui';
import type { ExtensionAPI, ExtensionContext, Theme } from '@earendil-works/pi-coding-agent';
import type { Job } from './types.ts';

function row(x: Job) {
  const text = stripTerminalSequences((x.label || '').slice(0, 512)).replace(/[\s\p{Cc}\p{Bidi_Control}]+/gu, ' ').trim();
  const note = x.wake === 'pending' ? 'notice pending'
    : x.state !== 'running' ? stateLabel(x.state) : x.wake === 'enabled' ? 'will notify' : '';
  return {
    text: text || shortId(x.id) || 'Background job', note, start: x.startedAt ?? x.createdAt, end: x.endedAt,
    deadline: x.state === 'running' || x.state === 'starting' ? x.deadlineAt : undefined,
    timedOut: x.reason === 'timeout',
  };
}

function draw({ text, note, start, end, deadline, timedOut }: ReturnType<typeof row>, width: number, now: number, theme: Theme) {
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

function roster(pi: ExtensionAPI, screen: ExtensionContext['ui']) {
  const view = activity(pi, screen);
  let previous = '';
  function update(jobs: readonly Job[] | Set<Job>, pending?: Set<Job>) {
    const count = (jobs instanceof Set ? jobs.size : jobs.length) + (pending?.size ?? 0);
    if (!count && !previous) return;
    const rows: ReturnType<typeof row>[] = [];
    let timed = false;
    for (const job of jobs) {
      if (rows.length < maxRows) rows.push(row(job));
      if (job.state !== 'finished') timed = true;
      if (timed && rows.length === maxRows) break;
    }
    // Pending deliveries fill spare rows but never need a clock.
    if (pending) for (const job of pending) {
      if (rows.length === maxRows) break;
      rows.push(row(job));
    }
    const key = count ? JSON.stringify([count, timed, rows]) : '';
    if (key === previous) return;
    previous = key;
    view.update('background', count ? [{ name: 'job', count, timed,
      render: (width, limit, now, theme) => rows.slice(0, limit).map(r => draw(r, width, now, theme)),
    }] : []);
  }
  return { update, release: view.release };
}
export { roster };
