import { getSelectPageIndex, isKeyRelease, matchesKey, truncateToWidth, visibleWidth, wrapTextWithAnsi } from '@earendil-works/pi-tui';
import { cell, elapsed, hints, money, short } from '../shared/activity.ts';
import { active, summary } from './records.ts';
import { label, line, type API } from './ui.ts';
import type { Context, Job, Profile, Settings } from './types.ts';

type Item = Job | Profile;
type Theme = Context['ui']['theme'];
export type Choice = { item?: Item; settings?: boolean; action: string };
export type Watch = (listener?: (jobs: Job[]) => void) => void;
const tabs = ['Runs', 'Profiles', 'Settings'];
const groups = ['Running', 'Queued', 'Recent'];
const group = (j: Job) => j.status === 'running' ? 0 : j.status === 'queued' ? 1 : 2;
const time = (j: Job) => j.completedAt ?? j.startedAt;
// A refresh can be a no-op (e.g. detach); don't re-sort recent history or
// invalidate the frame then. Only in-flight jobs have changing counters.
function observe(j: Job) {
  const { status, startedAt, completedAt, background, turns, runTokens, runTools, lastTool, contextPercent, detached, model } = j;
  const cost = j.ownUsage?.cost?.total, total = j.usage?.totalTokens;
  return () => j.status !== status || j.startedAt !== startedAt || j.completedAt !== completedAt
    || j.background !== background || j.turns !== turns
    || j.runTokens !== runTokens || j.runTools !== runTools || j.lastTool !== lastTool || j.contextPercent !== contextPercent
    || j.detached !== detached || j.model !== model || j.ownUsage?.cost?.total !== cost || j.usage?.totalTokens !== total;
}
const clean = (s: string) => line(s.slice(0, 512).toWellFormed()) + (s.length > 512 ? '…' : '');
const clamp = (n: number, max: number) => Math.max(0, Math.min(n, max));
// Keep an active child in the active section even if its owner already finished.
// Within each section, emit siblings immediately below their parent.
function ordered(jobs: Job[]) {
  const sorted = jobs.toSorted((a, b) => group(a) - group(b) || time(b) - time(a));
  if (!sorted.some(j => j.owner)) return sorted;
  const visible = new Set(sorted), roots = new Set(sorted), children = new Map<Job, Job[]>(), out: Job[] = [];
  for (const j of sorted) if (j.owner && visible.has(j.owner) && group(j.owner) === group(j)) {
    const siblings = children.get(j.owner);
    if (siblings) siblings.push(j); else children.set(j.owner, [j]);
    roots.delete(j);
  }
  function add(j: Job) { out.push(j); children.get(j)?.forEach(add); }
  roots.forEach(add);
  return out;
}
const mark = {
  running: ['success', '●'], queued: ['dim', '○'], completed: ['success', '✓'], steered: ['success', '✓'],
  stopped: ['muted', '○'], aborted: ['warning', '◷'], error: ['error', '✗'],
} as const;

// Deliberately exclude the live session, provider data and transcript. Only
// serialize a snapshot on request, never while rendering the fleet.
export function snapshot(job: Job) {
  const { turns, runTokens, runTools, sessionFile, outputFile, result, error } = job;
  return JSON.stringify({ ...summary(job, false), turns, runTokens, runTools, sessionFile, outputFile, error, result,
    worktree: recovery(job) },
    (_, v) => typeof v === 'string' && v.length > 4096 ? v.slice(0, 4096) + '…' : v, 2);
}

// Worktree cleanup appends its recovery note *after* the conversation and
// possibly a very long answer. Don't lose the path or branch in a head preview.
function recovery(job: Job) {
  if (!job.worktreeLost || !job.result) return;
  const tail = job.result.slice(-16384);
  const kept = tail.lastIndexOf('\n\nWorktree kept at '), saved = tail.lastIndexOf('\n\nChanges saved to branch ');
  const start = saved >= 0 ? saved : kept;
  return start < 0 ? undefined : tail.slice(start + 2, start + 4098);
}

function format(value: unknown): string {
  if (Array.isArray(value)) return value.length ? value.slice(0, 20).map(format).join(', ') + (value.length > 20 ? '…' : '') : 'none';
  return typeof value === 'boolean' ? value ? 'on' : 'off' : clean(String(value));
}

function details(item: Item | undefined, settings: Settings, width: number, theme: Theme, now: number) {
  const rows: string[] = [];
  const size = Math.min(item ? 13 : 25, Math.floor(width * 0.48));
  function field(key: string, value: unknown) {
    if (value == null || value === '') return;
    const title = theme.fg('muted', key);
    const text = theme.fg('text', format(value));
    if (key.length > size) rows.push(title, '  ' + text);
    else rows.push(theme.fg('muted', cell(key, size)) + '  ' + text);
  }
  if (!item) {
    rows.push(theme.bold('Effective settings'));
    for (const [k, v] of Object.entries(settings)) field(k, v ?? 'default');
  } else if (!('status' in item)) {
    const { name, description, prompt, path, enabled, ...fields } = item;
    rows.push(theme.fg('text', clean(description)));
    field('Status', enabled === false ? 'disabled' : 'enabled');
    field('Source', path ?? 'built-in');
    for (const [k, v] of Object.entries(fields)) field(k, v);
  } else {
    const j = item;
    const [color, icon] = mark[j.status];
    rows.push(theme.fg(color, `${icon} ${j.status}`) + theme.fg('muted', ` · ${j.background ? 'background' : 'foreground'} · `
      + (now < 0 && active(j) ? 'started ' + new Date(j.startedAt).toLocaleTimeString() : elapsed((j.completedAt ?? now) - j.startedAt))), clean(j.description));
    field('Parent', j.owner && label(j.owner));
    field('Error', j.error);
    field(j.status === 'steered' ? 'Wrapped up' : 'Stopped', j.stopReason ?? j.limit);
    if (j.maxMinutes) field('Time limit', elapsed(j.maxMinutes * 60000) + ' + 1:00 wrap-up');
    field('Last tool', j.lastTool);
    field('This run', [j.turns + ' turns', j.runTools != null && j.runTools + ' tools',
      j.runTokens != null && short(j.runTokens) + ' tokens'].filter(Boolean).join(' · '));
    if (j.contextPercent != null) field('Context', Math.round(j.contextPercent) + '%');
    field('Model', j.model && [j.model.provider, j.model.id].filter(Boolean).join('/'));
    field('Thinking', j.thinking);
    const own = j.ownUsage, total = j.usage;
    if (own || total) {
      const metrics = ['totalTokens', 'input', 'output', 'cacheRead', 'cacheWrite'] as const;
      const both = own && total && (own.cost?.total !== total.cost?.total || metrics.some(k => own[k] !== total[k]));
      const values = (u: Job['usage']) => [...metrics.map(k => String(u?.[k] ?? '—')), money(u?.cost?.total)];
      const left = values(own ?? total), right = both ? values(total) : undefined;
      const headers = ['Lifetime', own ? 'Own' : 'Inclusive', ...(right ? ['Inclusive'] : [])];
      const table = ['Tokens', 'Input', 'Output', 'Cache read', 'Cache write', 'Cost'].map((key, i) =>
        [key, left[i], ...(right ? [right[i]] : [])]);
      const align = (row: string[]) => row[0].padEnd(12) + row.slice(1).map(s => s.padStart(12)).join('  ');
      rows.push(theme.bold(align(headers)), ...table.map(align));
    }
    field('Profile', j.type);
    field('ID', j.id);
    field('Session', j.sessionFile);
    field('Output file', j.outputFile);
    const note = recovery(j);
    if (note) rows.push(theme.fg('accent', 'Worktree'), theme.fg('text', line(note)));
    field('Result', j.result);
  }
  return rows.flatMap(row => visibleWidth(row) <= width ? row : wrapTextWithAnsi(row, Math.max(2, width)));
}

function runRow(j: Job, selected: boolean, width: number, theme: Theme, now: number) {
  const [color, icon] = mark[j.status];
  const name = (j.owner ? '↳ ' : '') + clean(label(j));
  const tail = (width >= 58 && j.runTokens != null ? short(j.runTokens).padStart(5) + ' tok  ' : '')
    + (width >= 22 && (j.completedAt != null || now >= 0) ? elapsed((j.completedAt ?? now) - j.startedAt).padStart(6) : '');
  const room = Math.max(0, width - visibleWidth(tail) - 4);
  const size = room >= 25 ? Math.min(24, Math.floor(room * 0.42)) : room;
  const title = cell(name, size);
  return theme.fg(color, icon + ' ') + (selected ? theme.bold(theme.fg('accent', title)) : theme.fg('text', title))
    + (room > size ? theme.fg('muted', cell('  ' + clean(j.description), room - size)) : '') + theme.fg('dim', tail);
}

export function pick(ctx: Context, app: API, actions: (item: Item) => string[],
  conversation: (ctx: Context, job: Job) => Promise<void>, watch?: Watch) {
  return ctx.ui.custom<Choice | undefined>((tui, theme, keys, done) => {
    const hint = hints(keys);
    const accent = (s: string) => theme.bold(theme.fg('accent', s));
    const dim = (s: string) => theme.fg('dim', s);
    let tab = 0, page = 1, scroll = 0, maxScroll = 0;
    const cursor = [0, 0];
    let profiles: Profile[] | undefined, item: Item | undefined, action = '';
    // Cache at most two viewports. Live rows expire on the shared second tick.
    const cache = new Map<Job, string>();
    let runs: Job[] = [], counts = [0, 0, 0], missing = false;
    let source: Job[] = [], changes: (() => boolean)[] = [];
    let raw: string | undefined, body: string[] | undefined, frame: string[] | undefined;
    let columns = -1, height = -1, second = -1, viewing = false;
    // The viewer is an overlay: leave selection, scroll and refresh subscription intact.
    async function view(job: Job) {
      viewing = true;
      try { await conversation(ctx, job); }
      catch (error) { ctx.ui.notify(clean(String(error)), 'error'); }
      finally { viewing = false; }
    }
    function invalidate() { frame = body = undefined; cache.clear(); }
    function paint() { frame = undefined; tui.requestRender(); }
    function fleet(jobs: Job[]) {
      if (source.length === jobs.length && source.every((j, i) => j === jobs[i]) && !changes.some(changed => changed())) return false;
      const selected = runs[cursor[0]];
      cache.clear();
      source = jobs.slice();
      counts = [0, 0, 0];
      changes = [];
      for (const j of jobs) {
        counts[group(j)]++;
        if (active(j) || j.settled === false) changes.push(observe(j));
      }
      runs = ordered(jobs);
      const index = runs.indexOf(selected);
      cursor[0] = index < 0 ? clamp(cursor[0], runs.length - 1) : index;
      if (item && 'status' in item) {
        missing = !runs.includes(item);
        if (!actions(item).includes(action)) action = 'Conversation';
        body = undefined;
      }
      return true;
    }
    fleet(app.list());
    watch?.(jobs => { if (fleet(jobs) && tab === 0 && (!raw || missing)) paint(); });

    function list(width: number, now: number) {
      const rows: string[] = [];
      const pos = cursor[tab], count = tab ? profiles!.length + 1 : runs.length;
      if (!count) return [theme.fg('muted', 'No runs yet. Start an agent from Profiles.')];
      const start = clamp(pos - Math.floor(page / 2), count - page);
      let prev = -1;
      for (let i = start; i < Math.min(count, start + page); i++) {
        const prefix = i === pos ? accent('› ') : '  ';
        if (tab === 1) {
          const p = profiles![i];
          if (!p) { rows.push(prefix + theme.fg('accent', '+ Create agent')); continue; }
          const disabled = p.enabled === false;
          const title = cell(clean(p.name), Math.min(24, Math.max(8, Math.floor(width * 0.36))));
          rows.push(prefix + (i === pos ? accent(title) : theme.fg(disabled ? 'dim' : 'text', title))
            + (disabled ? dim('  disabled') : '') + theme.fg('muted', '  ' + clean(p.description)));
        } else {
          const j = runs[i], g = group(j);
          if (prev !== g && height >= 12) rows.push(theme.fg('muted', `${groups[g]}  ${counts[g]}`));
          prev = g;
          let row = i === pos ? undefined : cache.get(j);
          if (!row) {
            row = runRow(j, i === pos, width, theme, now);
            if (cache.size >= 2 * page) cache.clear();
            if (i !== pos) cache.set(j, row);
          }
          rows.push(prefix + row);
        }
      }
      if (!tab && height >= 10) {
        const j = runs[pos], cost = (j.ownUsage ?? j.usage)?.cost?.total;
        rows.push(theme.fg('muted', '  ' + [j.status, j.owner && label(j.owner), j.lastTool,
          app.settings.showModel && j.model && `${j.model.id}:${j.thinking ?? 'off'}`,
          j.turns + (j.turns === 1 ? ' turn' : ' turns'), (j.runTools ?? j.toolUses) + ((j.runTools ?? j.toolUses) === 1 ? ' tool' : ' tools'),
          j.contextPercent != null && Math.round(j.contextPercent) + '% ctx',
          app.settings.showCost && cost && money(cost), j.background ? 'background' : 'foreground',
          width < 40 && j.description].filter(Boolean).map(s => clean(String(s))).join(' · ')));
      }
      return rows;
    }

    function render(width: number) {
      const h = tui.terminal.rows;
      // Pi and the shared activity clock already repaint. Never schedule a tick.
      const live = !tab && !raw && !missing && (item && 'status' in item ? active(item) : counts[0] + counts[1]);
      // With the widget hidden there may be no clock. Don't leave a stale
      // stopwatch on screen or create a second timer just for the menu.
      const now = live && app.ticking?.() !== false ? Date.now() : -1, tick = Math.floor(now / 1000);
      if (frame && columns === width && height === h && tick === second) return frame;
      if (columns !== width) cache.clear();
      else if (tick !== second) for (const j of cache.keys()) if (active(j)) cache.delete(j);
      if (columns !== width || tick !== second) body = undefined;
      columns = width; height = h; second = tick;
      const narrow = width < 50;
      const heading = item ? accent(clean('status' in item ? label(item) : item.name))
        + dim(raw ? ' · Snapshot' : 'status' in item ? ' · Details & usage' : ' · Profile')
        : tabs.map((s, i) => i === tab ? accent(s) : dim(s)).join('  ');
      const rows = [(narrow ? '' : theme.bold('Agents') + '   ') + (!item && width < 25 ? accent(tabs[tab]) + dim('  Tab →') : heading)];
      let help: string;
      if (missing) {
        rows.push(theme.fg('warning', 'Run changed or no longer available.'));
        help = 'Esc back';
      } else if (item || tab === 2) {
        page = clamp(h - 8, 18) || 1;
        body ??= raw ? wrapTextWithAnsi(raw, Math.max(2, width)) : details(item, app.settings, width, theme, now);
        maxScroll = Math.max(0, body.length - page);
        scroll = clamp(scroll, maxScroll);
        rows.push(...body.slice(scroll, scroll + page));
        if (raw) help = '↑↓ scroll  Esc back';
        else if (!item) help = narrow ? 'Tab  ↑↓  ↵ edit  Esc' : 'Tab/←→ tabs  ↑↓ scroll  Enter edit  Esc close';
        else {
          const options = actions(item);
          const button = (a: string) => {
            const color = a === 'Delete' || a === 'Stop' ? 'error' : a === action ? 'accent' : 'muted';
            return a === action ? theme.bold(theme.fg(color, '› ' + a)) : theme.fg(color, a);
          };
          const bar = options.map(button).join('   ');
          rows.push(visibleWidth(bar) <= width ? bar : button(action) + dim(`  ${options.indexOf(action) + 1}/${options.length}`));
          const extra = 'status' in item ? (width >= 73 ? '  c conversation  v raw' : '  v raw') : '';
          help = width < 36 ? '←→  ↵  ↑↓  Esc' : (narrow ? '←→ action  ↵  ↑↓' : '←→ action  Enter  ↑↓ scroll') + extra + '  Esc back';
        }
        if (maxScroll && !narrow) rows[0] += dim(`  ${scroll + 1}–${scroll + page}/${body.length}`);
      } else {
        page = clamp(h - (tab ? 7 : 10), 14) || 1;
        rows.push(...list(width, now));
        const total = tab ? profiles!.length + 1 : runs.length;
        if (total > page) rows[0] += dim(`   ${cursor[tab] + 1}/${total}`);
        help = narrow ? 'Tab  ↑↓  ↵ open  Esc' : 'Tab/←→ tabs  ↑↓ select  Enter open  Esc close';
        if (width >= 68 && total > page) help += '  PgUp/Dn page';
      }
      rows.push(dim(hint(help)));
      if (rows.length > h) rows.length = Math.max(1, h);
      return frame = rows.map(row => truncateToWidth(row, width, '…'));
    }

    function handleInput(data: string) {
      if (viewing || isKeyRelease(data)) return;
      const left = keys.matches(data, 'tui.editor.cursorLeft') || matchesKey(data, 'shift+tab');
      const right = keys.matches(data, 'tui.editor.cursorRight') || matchesKey(data, 'tab');
      if (keys.matches(data, 'tui.select.cancel')) {
        if (raw) raw = undefined;
        else if (item) { item = undefined; missing = false; }
        else return done(undefined);
        scroll = 0; body = undefined;
      } else if (missing) return;
      else if ((left || right) && !raw) {
        const delta = left ? -1 : 1;
        if (item) {
          const options = actions(item);
          action = options[(options.indexOf(action) + delta + options.length) % options.length];
        } else {
          tab = (tab + delta + tabs.length) % tabs.length;
          if (tab === 1 && !profiles) {
            try {
              profiles = app.profiles().toSorted((a, b) => Number(a.enabled === false) - Number(b.enabled === false)
                || a.name.localeCompare(b.name));
            } catch (error) { profiles = []; ctx.ui.notify(clean(String(error)), 'error'); }
          }
          scroll = 0; body = undefined;
        }
      } else if (!raw && matchesKey(data, 'c') && item && 'status' in item) {
        return void view(item);
      } else if (matchesKey(data, 'v') && item && 'status' in item) {
        raw = raw ? undefined : snapshot(item).split('\n').map(line).join('\n');
        scroll = 0; body = undefined;
      } else if (!raw && keys.matches(data, 'tui.select.confirm')) {
        if (item) {
          if (action === 'Conversation' && 'status' in item) return void view(item);
          if (actions(item).includes(action)) return done({ item, action });
        } else if (tab === 2) return done({ action: 'Edit', settings: true });
        else {
          item = tab ? profiles![cursor[1]] : runs[cursor[0]];
          if (!item) return tab ? done({ action: 'Edit' }) : undefined;
          action = actions(item)[0];
          scroll = 0; body = undefined;
        }
      } else {
        const reading = item || tab === 2;
        const pos = reading ? scroll : cursor[tab];
        const max = reading ? maxScroll : tab ? profiles!.length : runs.length - 1;
        const next = keys.matches(data, 'tui.select.up') ? pos - 1 : keys.matches(data, 'tui.select.down') ? pos + 1
          : keys.matches(data, 'tui.editor.cursorLineStart') ? 0 : keys.matches(data, 'tui.editor.cursorLineEnd') ? max : getSelectPageIndex(keys, data, pos, max + 1, page);
        if (next == null || clamp(next, max) === pos) return;
        if (reading) scroll = clamp(next, max); else cursor[tab] = clamp(next, max);
      }
      paint();
    }
    return { capturesViewportInput: true, render, invalidate, handleInput, dispose: () => watch?.() };
  });
}
