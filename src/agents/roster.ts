import type { ExtensionAPI, Theme } from '@earendil-works/pi-coding-agent';
import { Text, stripTerminalSequences, truncateToWidth, visibleWidth } from '@earendil-works/pi-tui';
import { cell, disclosure, elapsed, notice, short, single } from '../shared/display.ts';
import type { Job, Owner, RecordData, Settings } from './types.ts';

const label = (owner: Owner | RecordData) => 'program' in owner && owner.program ? 'JavaScript job' : owner.handle ?? owner.type;
const line = (text: string) => stripTerminalSequences(text).replace(/[\s\p{Cc}\p{Bidi_Control}]+/gu, ' ');

function role(job: Pick<Job, 'type' | 'handle'>) {
  if (!job.handle || !job.type || job.handle === job.type) return '';
  const profile = line(job.type.slice(0, 512));
  return line(job.handle.slice(0, 512)).toLowerCase() === profile.toLowerCase() ? '' : profile;
}

// Snapshot labels on fleet changes. Read only scalar statistics on the shared clock.
function entry(job: Job) {
  return { job, name: line(label(job).slice(0, 512)), profile: role(job), title: line(job.description.slice(0, 512)),
    start: job.startedAt ?? job.invokedAt, queued: job.status === 'queued' };
}
type Entry = ReturnType<typeof entry>;

function stats(row: Entry, width: number, spare: number, clock: string, theme: Theme) {
  const { job, queued } = row;
  if (queued) return theme.fg('dim', width >= 19 ? 'queued' : '');
  if (width < 11) return '';
  const time = theme.fg('dim', clock);
  if (spare < 5) return time;
  // Spare columns beyond name, role, clock and a short description. Count gaps too.
  const wide = width >= 104 && spare >= 43;
  const unit = width >= 70 && spare >= 9;
  if (unit) spare -= 4;
  const pct = job.contextPercent;
  const context = pct === undefined ? '—' : Math.round(pct) + '%';
  const color = pct === undefined ? 'dim' : pct >= 90 ? 'error' : pct >= 75 ? 'warning' : 'accent';
  const filled = pct === undefined ? 0 : Math.max(0, Math.min(8, Math.round(pct * 0.08)));
  const bar = wide && width >= 112 && spare >= 48 ? theme.fg(color, '▰'.repeat(filled)) + theme.fg('dim', '·'.repeat(8 - filled)) + ' ' : '';
  const fields = [bar + theme.fg(color, context.padStart(4)) + (unit ? theme.fg('dim', ' ctx') : ''), time];
  if (spare >= 11) fields.unshift(theme.fg('muted', short(job.runTokens ?? 0).padStart(5)) + (wide ? theme.fg('dim', ' tok') : ''));
  if (spare >= 21) {
    const count = (n: number, unit: string, icon: string) => theme.fg('muted', short(n).padStart(3))
      + theme.fg('dim', wide ? ' ' + unit + (n === 1 ? ' ' : 's') : icon);
    fields.unshift(count(job.turns, 'turn', '↻'), count(job.runTools ?? 0, 'tool', '⚙'));
  }
  return fields.join(wide ? '  ' : ' ');
}

function roster(rows: Entry[], width: number, limit: number, now: number, settings: Settings, theme: Theme) {
  const shown = rows.slice(0, limit);
  const clocks = shown.map(({ queued, start }) => queued ? '' : elapsed(now - start));
  const base = width >= 38 ? 6 : 4;
  const clockWidth = Math.max(base, ...clocks.map(s => s.length));
  const gap = width >= 52 ? 2 : 1;
  const names = Math.min(22, Math.max(8, ...shown.map(r => visibleWidth(r.name) + (r.job.owner ? 2 : 0))));
  const roles = Math.min(16, Math.max(0, ...shown.map(r => visibleWidth(r.profile))));
  const spare = width - 2 - gap - clockWidth - names - (roles ? roles + gap : 0);
  const titles = width >= 52 && spare >= 8;
  const right = shown.map((row, i) => stats(row, width, spare - (titles ? 8 : 0), clocks[i].padStart(clockWidth), theme));
  const space = Math.max(1, width - 2 - gap - Math.max(0, ...right.map(visibleWidth)));
  const roleSize = space >= 13 ? Math.min(roles, Math.max(5, space - names - gap)) : 0;
  const roleSpace = roleSize ? roleSize + gap : 0;
  const nameSize = Math.min(names, space - roleSpace);
  const lines = shown.map(({ job, name, profile, title, queued }, i) => {
    const dot = queued ? theme.fg('dim', '○ ') : theme.fg('success', '● ');
    const prefix = job.owner && width >= 55 ? theme.fg('dim', '↳ ') : '';
    const size = width - 2 - visibleWidth(right[i]);
    let left = prefix + theme.bold(theme.fg('accent', cell(name, Math.max(1, nameSize - (prefix ? 2 : 0)))));
    if (roleSize) left += ' '.repeat(gap) + theme.fg('muted', cell(profile, roleSize));
    if (titles) {
      const cost = settings.showCost && (job.ownUsage ?? job.usage)?.cost?.total;
      const price = cost ? (cost < 0.01 ? '<$0.01' : '~$' + cost.toFixed(2)) : '';
      const model = settings.showModel && job.model ? line(job.model.id) : '';
      const description = [price, model, title].filter(Boolean).join(' ');
      left += '  ' + theme.fg('text', cell(description, size - nameSize - gap - 2 - roleSpace));
    } else left += ' '.repeat(Math.max(0, size - gap - nameSize - roleSpace));
    return truncateToWidth(dot + left + ' '.repeat(gap) + right[i], width);
  });
  return lines;
}

function registerNotices(pi: ExtensionAPI, noticeType: string) {
  type Task = { id: string; description: string; unknown?: boolean };
  pi.registerMessageRenderer(noticeType, (message, options, theme) => notice(message, options.expanded, expanded => {
    const { content, details } = message;
    const first = details as Task & { lostWork: boolean; others?: Task[] } | undefined;
    const marker = disclosure(theme, expanded) + (first?.lostWork ? theme.fg('warning', '○ ') : '');
    if (expanded) return new Text(marker + stripTerminalSequences(String(content)), 0, 0);
    if (!first?.lostWork) return single(marker + theme.fg('muted', 'Agent notification'));
    const rows = [first, ...(first.others ?? [])];
    if (rows.some(r => r.unknown)) {
      const outcomes = rows.map(r => `${r.unknown ? 'Outcome unknown' : 'Interrupted'}: ${r.description || r.id}`);
      return single(marker + line(outcomes.join(' · ')));
    }
    const tasks = rows.map(r => r.description).filter(Boolean);
    return single(marker + line(tasks.length ? (tasks.length === 1 ? 'Agent' : 'Agents') + ' interrupted: ' + tasks.join(' · ') : String(content)));
  }));
}

export { entry, label, line, role, registerNotices, roster };
