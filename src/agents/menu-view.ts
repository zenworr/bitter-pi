import { join } from 'node:path';
import { CONFIG_DIR_NAME, getAgentDir } from '@earendil-works/pi-coding-agent';
import { getSelectPageIndex, isKeyRelease, matchesKey, truncateToWidth, visibleWidth, wrapTextWithAnsi } from '@earendil-works/pi-tui';
import { cell, elapsed, hints, money, short } from '../shared/activity.ts';
import { active, away, isLive, runningChildren, summary } from './records.ts';
import { notify } from '../shared/notify.ts';
import { label, line, role } from './roster.ts';
import type { API } from './ui.ts';
import type { Context, Job, Profile, RecordData } from './types.ts';

type Item = RecordData | Profile;
type Theme = Context['ui']['theme'];
export type Choice = { item: Item; action: string };
export type Watch = (listener?: (jobs: RecordData[]) => void) => void;
const tabs = ['Runs', 'Profiles', 'Settings'];
const groups = ['Running', 'Queued', 'Running on other branches', 'Queued on other branches', 'Other branches · results not saved', 'Finished'];
function group(j: RecordData) {
  if (!active(j)) return away(j) ? 4 : 5;
  return (away(j) ? 2 : 0) + Number(j.status === 'queued');
}
const time = (j: RecordData) => j.completedAt ?? j.startedAt ?? j.invokedAt ?? 0;
export function duration(j: RecordData, now: number) {
  const end = j.completedAt ?? (active(j) && now >= 0 ? now : undefined);
  return end == null || j.startedAt == null ? undefined : elapsed(end - j.startedAt);
}
// A refresh can be a no-op; don't re-sort saved history or
// invalidate the frame then. Only in-flight jobs have changing counters.
function observe(j: Job) {
  const other = away(j);
  const { status, startedAt, completedAt, turns, runTokens, runTools, lastTool, contextPercent, model, session } = j;
  const cost = j.ownUsage?.cost?.total, total = j.usage?.totalTokens, settled = j.settled;
  return () => away(j) !== other || j.status !== status || j.startedAt !== startedAt || j.completedAt !== completedAt
    || j.turns !== turns
    || j.runTokens !== runTokens || j.runTools !== runTools || j.lastTool !== lastTool || j.contextPercent !== contextPercent
    || j.session !== session || j.settled !== settled || j.model !== model || j.ownUsage?.cost?.total !== cost || j.usage?.totalTokens !== total;
}
function activity(j: RecordData) {
  return isLive(j) && j.status === 'running' ? j.progress : undefined;
}
const clean = (s: string) => line(s.slice(0, 512).toWellFormed()) + (s.length > 512 ? '…' : '');
const countOf = (n: number, unit: string, value = String(n)) => `${value} ${unit}${n === 1 ? '' : 's'}`;
const clamp = (n: number, max: number) => Math.max(0, Math.min(n, max));
// Keep an active child in the active section even if its owner already finished.
// Within each section, emit siblings immediately below their parent.
function ordered(jobs: RecordData[]) {
  const sorted = jobs.toSorted((a, b) => group(a) - group(b) || time(b) - time(a));
  if (!sorted.some(j => isLive(j) && j.owner)) return sorted;
  const visible = new Set(sorted.filter(isLive)), nested = new Set<RecordData>(), children = new Map<Job, Job[]>(), out: RecordData[] = [];
  for (const j of visible) if (j.owner && !j.owner.program && visible.has(j.owner) && group(j.owner) === group(j)) {
    const siblings = children.get(j.owner);
    if (siblings) siblings.push(j); else children.set(j.owner, [j]);
    nested.add(j);
  }
  function add(j: RecordData) { out.push(j); if (isLive(j)) children.get(j)?.forEach(add); }
  for (const j of sorted) if (!nested.has(j)) add(j);
  return out;
}
export const statusLabel = (job: RecordData) => job.status === 'completed' && job.limit ? 'completed after time warning'
  : job.status === 'aborted' ? 'timed out' : job.status === 'unknown' ? 'Outcome unknown' : job.status;
const reasons: Record<string, string> = {
  caller: 'stop requested', supervisor: 'stopped by supervisor', user: 'stopped by user', owner_end: 'the agent or program that started it ended',
  session_end: 'Pi session ended or moved to another branch', time: 'time limit reached',
};
const mark = {
  running: ['success', '●'], queued: ['dim', '○'], completed: ['success', '✓'],
  unknown: ['warning', '?'], stopped: ['muted', '○'], aborted: ['warning', '◷'], error: ['error', '✗'],
} as const;

// Deliberately exclude the live session, provider data and transcript. Only
// serialize a snapshot on request, never while rendering the fleet.
export function snapshot(job: RecordData) {
  const { sessionFile, result, earlierAnswers, error } = job;
  const run = isLive(job) ? { pendingMessages: job.lineage?.box?.size, runningChildren: runningChildren(job), turns: job.turns, runTokens: job.runTokens, runTools: job.runTools } : undefined;
  return JSON.stringify({ ...summary(job, false), ...run, ...activity(job), sessionFile, error, result, earlierAnswers },
    (_, v) => typeof v === 'string' && v.length > 4096 ? v.slice(0, 4096) + '…' : v, 2);
}

export function settingsPaths(ctx: Context) {
  const paths = [join(getAgentDir(), 'subagents.json')];
  if (ctx.isProjectTrusted()) paths.push(join(ctx.cwd, CONFIG_DIR_NAME, 'subagents.json'));
  return paths;
}

function format(value: unknown): string {
  // Match the true/false and list spellings used in settings and profiles.
  if (Array.isArray(value)) return `[${value.slice(0, 20).map(format).join(', ')}${value.length > 20 ? ', …' : ''}]`;
  return clean(String(value));
}

function details(ctx: Context, item: Item | undefined, app: API, width: number, theme: Theme, now: number) {
  const rows: string[] = [];
  const size = Math.min(item ? 14 : 25, Math.floor(width * 0.48));
  function field(key: string, value: unknown) {
    if (value == null || value === '') return;
    const title = theme.fg('muted', key);
    const text = theme.fg('text', format(value));
    if (key.length > size || visibleWidth(text) + size + 2 > width) rows.push(title, text);
    else rows.push(theme.fg('muted', cell(key, size)) + '  ' + text);
  }
  if (!item) {
    rows.push(theme.bold('Current settings') + theme.fg('dim', ' · read-only'));
    for (const [k, v] of Object.entries(app.settings)) field(k, v ?? 'No limit');
    if (app.externalSettings) rows.push(theme.fg('muted', 'Supplied by host'));
    else {
      const paths = settingsPaths(ctx);
      rows.push(theme.bold('Settings files'), theme.fg('muted', (paths.length > 1
        ? 'Set defaults in the first file. Use the second file to override them for this project.'
        : 'Create or change this file to set defaults.')
        + ' Run /reload in Pi to apply changes when no agents or jobs are running.'));
      for (const path of paths) rows.push(theme.fg('muted', clean(path)));
    }
  } else if (!('status' in item)) {
    const { name, description, prompt, path, enabled, ...fields } = item;
    rows.push(theme.fg('text', clean(description)));
    field('Status', enabled === false ? 'disabled' : 'enabled');
    field('Source', path ?? (app.externalSettings ? 'host' : 'built-in'));
    if (item.isolated) rows.push(theme.fg('muted', 'No delegation or peer messages. Files are still shared.'));
    if (enabled !== false && !item.tools) field('tools (built-in)', 'inherited');
    for (const [k, v] of Object.entries(fields)) {
      const off = item.isolated && (k === 'extensions' || k === 'skills' || (k === 'allowedSubagents' && v != null));
      field(k === 'tools' ? 'tools (built-in) · pinned' : k.replace(/[A-Z]/g, c => '_' + c.toLowerCase()), off ? 'off (isolated)' : v);
      if (k === 'tools' && item.tools && !item.isolated && item.extensions !== false)
        rows.push(theme.fg('muted', 'Extensions can add tools beyond this list.'));
    }
  } else {
    const j = item;
    const [color, icon] = mark[j.status] ?? mark.stopped;
    const clock = duration(j, now) ?? (j.startedAt != null ? 'started ' + new Date(j.startedAt).toLocaleTimeString()
      : j.invokedAt != null ? 'requested ' + new Date(j.invokedAt).toLocaleTimeString() : '');
    rows.push(theme.fg(color, `${icon} ${statusLabel(j)}`) + (clock ? theme.fg('muted', ` · ${clock}`) : ''), clean(j.description));
    if (away(j)) rows.push(theme.fg('warning', j.status === 'queued'
      ? 'Other branch · return to that branch before a slot opens, or this run will stop.'
      : active(j) ? 'Other branch' : 'Other branch · result not saved. Return to that branch before quitting or reloading to save it.'));
    const progress = activity(j);
    if (progress) {
      const { activity, toolName, activityStartedAt, lastProgressAt } = progress;
      const what = activity === 'tool' ? `Running ${toolName}`
        : activity === 'waiting' ? (toolName === 'wait' ? 'Waiting for mail or results' : 'Waiting for delegates')
        : activity === 'inference' ? 'Model inference' : activity === 'compacting' ? 'Compacting context'
        : activity === 'retrying' ? 'Retrying' : 'Settling';
      const since = now < 0 ? `since ${new Date(activityStartedAt).toLocaleTimeString()}` : elapsed(now - activityStartedAt);
      field('Activity', `${what} · ${since}`);
      field('Last progress', now < 0 ? new Date(lastProgressAt).toLocaleTimeString() : `${elapsed(now - lastProgressAt)} ago`);
    }
    if (isLive(j)) {
      if (j.lineage?.box?.size) field('Pending mail', j.lineage.box.size);
      const active = runningChildren(j);
      if (active) field('Live subagents', active);
    }
    field(progress ? 'Last error' : 'Error', j.error);
    const reason = j.stopReason ?? (j.status === 'aborted' ? j.limit : undefined);
    if (reason) field('Stop reason', reasons[reason] ?? reason);
    field('Result', j.result);
    field('ID', j.id);
    field('Run number', j.invocation);
    if (isLive(j)) field('Started by', j.owner && label(j.owner));
    if (isLive(j)) {
      if (!progress?.toolName) field('Last tool', j.lastTool);
      field('This run', [countOf(j.turns, 'turn'), j.runTools != null && countOf(j.runTools, 'tool call'),
        j.runTokens != null && countOf(j.runTokens, 'token', short(j.runTokens))].filter(Boolean).join(' · '));
      if (j.contextPercent != null) field('Context used', Math.round(j.contextPercent) + '%');
    }
    field('Model', isLive(j) && j.model ? [j.model.provider, j.model.id].filter(Boolean).join('/') : j.modelId);
    field('Thinking', j.thinking);
    field('Built-ins', j.builtins);
    field('All tool calls', j.toolUses);
    const own = j.ownUsage, total = j.usage;
    if (own || total) {
      const metrics = ['totalTokens', 'input', 'output', 'cacheRead', 'cacheWrite'] as const;
      const both = own && total && (own.cost?.total !== total.cost?.total || metrics.some(k => own[k] !== total[k]));
      const values = (u: RecordData['usage']) => [...metrics.map(k => String(u?.[k] ?? '—')), money(u?.cost?.total)];
      const left = values(own ?? total), right = both ? values(total) : undefined;
      const headers = ['All runs', own ? 'This agent' : 'With subagents', ...(right ? ['With subagents'] : [])];
      const table = ['Tokens', 'Input', 'Output', 'Cache read', 'Cache write', 'Cost'].map((key, i) =>
        [key, left[i], ...(right ? [right[i]] : [])]);
      const align = (row: string[]) => row[0].padEnd(12) + row.slice(1).map((s, i) => s.padStart(Math.max(10, headers[i + 1].length))).join('  ');
      rows.push(theme.bold(align(headers)), ...table.map(align));
    }
    field('Profile', j.type);
    field('Session', j.sessionFile);
  }
  return rows.flatMap(row => visibleWidth(row) <= width ? row : wrapTextWithAnsi(row, Math.max(2, width)));
}

function runRow(j: RecordData, selected: boolean, width: number, theme: Theme, now: number) {
  const [color, icon] = mark[j.status] ?? mark.stopped;
  const name = (isLive(j) && j.owner ? '↳ ' : '') + clean(label(j));
  // Reserve both columns so queued and saved runs align with running ones.
  const tail = (width >= 58 ? (isLive(j) && j.runTokens != null ? short(j.runTokens).padStart(5) + ' tok' : '').padEnd(9) : '')
    + (width >= 22 ? ' ' + (duration(j, now) ?? '').padStart(7) : '');
  const room = Math.max(0, width - visibleWidth(tail) - 4);
  const profile = role(j);
  const remaining = room - (profile ? visibleWidth(profile) + 2 : 0);
  const budget = profile && room >= 12 ? room - Math.min(7, visibleWidth(profile) + 2) : room;
  const size = room >= 12 ? Math.min(budget, 24, Math.max(6, visibleWidth(name), Math.floor(remaining * 0.42))) : room;
  const title = cell(name, size);
  return theme.fg(color, icon + ' ') + (selected ? theme.bold(theme.fg('accent', title)) : theme.fg('text', title))
    + (room > size ? theme.fg('muted', cell('  ' + (profile ? profile + '  ' : '') + clean(j.description), room - size)) : '') + theme.fg('dim', tail);
}

export function pick(ctx: Context, app: API, actions: (item: Item) => string[],
  conversation: (ctx: Context, job: RecordData, monitor: API['monitor']) => Promise<void>, watch?: Watch, previous?: RecordData) {
  return ctx.ui.custom<Choice | undefined>((tui, theme, keys, done) => {
    const hint = hints(keys);
    const accent = (s: string) => theme.bold(theme.fg('accent', s));
    const dim = (s: string) => theme.fg('dim', s);
    let tab = 0, page = 1, scroll = 0, maxScroll = 0;
    const cursor = [0, 0];
    let profiles: Profile[] | undefined, item: Item | undefined, action = '';
    // Cache at most two viewports. Live rows expire on the shared second tick.
    const cache = new Map<RecordData, string>();
    let runs: RecordData[] = [], counts = groups.map(() => 0), missing = false;
    let source: RecordData[] = [], changes: (() => boolean)[] = [];
    let raw: string | undefined, body: string[] | undefined, frame: string[] | undefined;
    let columns = -1, height = -1, second = -1, viewing = false;
    // The viewer is an overlay: leave selection, scroll and refresh subscription intact.
    async function view(job: RecordData) {
      viewing = true;
      try { await conversation(ctx, job, app.monitor); }
      catch (error) { notify(ctx, clean(String(error)), 'error'); }
      finally { viewing = false; }
    }
    function invalidate() { frame = body = undefined; cache.clear(); }
    function paint() { frame = undefined; tui.requestRender(); }
    function fleet(jobs: RecordData[]) {
      if (source.length === jobs.length && source.every((j, i) => j === jobs[i]) && !changes.some(changed => changed())) return false;
      const selected = runs[cursor[0]] ?? previous;
      cache.clear();
      source = jobs;
      counts = groups.map(() => 0);
      changes = [];
      for (const j of jobs) {
        counts[group(j)]++;
        if (isLive(j) && (active(j) || j.settled === false || away(j))) changes.push(observe(j));
      }
      runs = ordered(jobs);
      // Branches can resume the same ID at the same run number. Prefer identity;
      // fall back to a saved record when a parked session was evicted.
      let index = selected ? runs.indexOf(selected) : -1;
      if (index < 0 && selected && !away(selected))
        index = runs.findIndex(j => !away(j) && j.id === selected.id && j.invocation === selected.invocation);
      cursor[0] = index < 0 ? clamp(cursor[0], runs.length - 1) : index;
      if (item && 'status' in item) {
        missing = !runs.includes(item);
        if (!actions(item).includes(action)) action = 'Conversation';
        body = undefined;
      }
      return true;
    }
    fleet(app.withSaved(app.list()));
    watch?.(jobs => { if (fleet(jobs) && tab === 0 && (!raw || missing)) paint(); });

    function list(width: number, now: number) {
      const rows: string[] = [];
      const pos = cursor[tab], count = tab ? profiles!.length : runs.length;
      if (!count) return wrapTextWithAnsi(theme.fg('muted', tab ? 'No profiles available.' : 'No agent runs yet. Press Tab to view Profiles.'), Math.max(2, width));
      const start = clamp(pos - Math.floor(page / 2), count - page);
      let prev = -1;
      for (let i = start; i < Math.min(count, start + page); i++) {
        const prefix = i === pos ? accent('› ') : '  ';
        if (tab === 1) {
          const p = profiles![i];
          const disabled = p.enabled === false;
          const title = cell(clean(p.name), Math.min(24, Math.max(8, Math.floor(width * 0.36))));
          rows.push(prefix + (i === pos ? accent(title) : theme.fg(disabled ? 'dim' : 'text', title))
            + (disabled ? dim('  disabled') : '') + theme.fg('muted', '  ' + clean(p.description)));
        } else {
          const j = runs[i], g = group(j);
          if (prev !== g && (height >= 12 || away(j))) rows.push(theme.fg('muted', `${groups[g]}  ${counts[g]}`));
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
        const live = isLive(j) ? j : undefined;
        const tools = j.toolUses;
        // Name the run this line describes, unless that would crowd out its status or error.
        const name = width >= 36 && truncateToWidth(clean(label(j)), Math.min(24, Math.floor(width * 0.3)), '…');
        const state = j.error ? statusLabel(j) + ' · ' + clean(j.error) : statusLabel(j);
        const prefix = name && visibleWidth(name) + visibleWidth(state) + 5 <= width && name;
        rows.push(theme.fg('muted', '  ' + [prefix, state, live?.lastTool,
          app.settings.showModel && live?.model && `${live.model.id}:${live.thinking ?? 'off'}`,
          live && countOf(live.turns, 'turn'), tools != null && countOf(tools, 'total tool call'),
          live?.contextPercent != null && Math.round(live.contextPercent) + '% context',
          app.settings.showCost && cost && money(cost), j.invocation && `run ${j.invocation}`,
          live?.owner && `started by ${label(live.owner)}`,
          width < 40 && j.description].filter(Boolean).map(s => clean(String(s))).join(' · ')));
      }
      return rows;
    }

    function render(width: number) {
      const h = tui.terminal.rows;
      // Pi and the shared activity clock already repaint. Never schedule a tick.
      // An errored agent may still have live delegates or receive their mail.
      const live = !tab && !raw && !missing && (item && 'status' in item ? active(item) || (isLive(item) && item.status === 'error')
        : runs.length && active(runs[0]));
      // With the widget hidden there may be no clock. Don't leave a stale
      // stopwatch on screen or create a second timer just for the menu.
      const sample = live ? Date.now() : -1, now = live && app.ticking?.() !== false ? sample : -1;
      const tick = Math.floor((item ? sample : now) / 1000);
      if (frame && columns === width && height === h && tick === second) return frame;
      if (columns !== width) cache.clear();
      else if (tick !== second) for (const j of cache.keys()) if (active(j)) cache.delete(j);
      if (columns !== width || tick !== second) body = undefined;
      columns = width; height = h; second = tick;
      const narrow = width < 50;
      const heading = item ? accent(clean('status' in item ? label(item) : item.name))
        + dim(raw ? ' · Raw data' : 'status' in item ? ' · Details & usage' : ' · Profile')
        : tabs.map((s, i) => i === tab ? accent(s) : dim(s)).join('  ');
      const rows = [(narrow ? '' : theme.bold('Agents') + '   ') + (!item && width < 25 ? accent(tabs[tab]) + dim('  Tab →') : heading)];
      let help: string;
      if (missing) {
        rows.push(...wrapTextWithAnsi(theme.fg('warning', 'This run changed or is no longer available.'), Math.max(2, width)));
        help = 'Esc back';
      } else if (item || tab === 2) {
        page = clamp(h - 10, 18) || 1;
        body ??= raw ? wrapTextWithAnsi(raw, Math.max(2, width)) : details(ctx, item, app, width, theme, now);
        maxScroll = Math.max(0, body.length - page);
        scroll = clamp(scroll, maxScroll);
        rows.push(...body.slice(scroll, scroll + page));
        if (raw) help = '↑↓ scroll  Esc back';
        else if (!item) help = narrow ? 'Tab  ↑↓  Esc' : 'Tab/←→ tabs  ↑↓ scroll  Esc close';
        else if (!action) help = '↑↓ scroll  Esc back';
        else {
          const options = actions(item);
          const button = (a: string) => {
            const color = a === 'Stop' ? 'error' : a === action ? 'accent' : 'muted';
            return a === action ? theme.bold(theme.fg(color, '› ' + a)) : theme.fg(color, a);
          };
          const bar = options.map(button).join('   ');
          rows.push(visibleWidth(bar) <= width ? bar : button(action) + dim(`  ${options.indexOf(action) + 1}/${options.length}`));
          const extra = 'status' in item ? (width >= 73 ? '  c conversation  v raw' : '  v raw') : '';
          const cycle = options.length > 1 ? '←→ action  ' : '';
          help = width < 36 ? (cycle ? '←→  ' : '') + '↵  ↑↓  Esc'
            : cycle + (narrow ? '↵  ↑↓' : 'Enter  ↑↓ scroll') + extra + '  Esc back';
        }
        if (maxScroll) rows[0] += dim(`  ${scroll + 1}–${scroll + page}/${body.length}`);
      } else {
        page = clamp(h - 7 - (tab ? 0 : Math.max(3, counts.filter(Boolean).length)), 14) || 1;
        rows.push(...list(width, now));
        const total = tab ? profiles!.length : runs.length;
        if (total > page) rows[0] += dim(`   ${cursor[tab] + 1}/${total}`);
        help = !total ? 'Tab/←→ tabs  Esc close' : narrow ? 'Tab  ↑↓  ↵ open  Esc' : 'Tab/←→ tabs  ↑↓ select  Enter open  Esc close';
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
          if (options.length < 2) return;
          action = options[(options.indexOf(action) + delta + options.length) % options.length];
        } else {
          tab = (tab + delta + tabs.length) % tabs.length;
          if (tab === 1 && !profiles) {
            try {
              profiles = app.profiles().toSorted((a, b) => Number(a.enabled === false) - Number(b.enabled === false)
                || a.name.localeCompare(b.name));
            } catch (error) { profiles = []; notify(ctx, clean(String(error)), 'error'); }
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
        } else if (tab !== 2) {
          item = tab ? profiles![cursor[1]] : runs[cursor[0]];
          if (!item) return;
          action = actions(item)[0] ?? '';
          scroll = 0; body = undefined;
        }
      } else {
        const reading = item || tab === 2;
        const pos = reading ? scroll : cursor[tab];
        const max = reading ? maxScroll : (tab ? profiles!.length : runs.length) - 1;
        const next = keys.matches(data, 'tui.select.up') ? pos - 1 : keys.matches(data, 'tui.select.down') ? pos + 1
          : keys.matches(data, 'tui.editor.cursorLineStart') ? 0 : keys.matches(data, 'tui.editor.cursorLineEnd') ? max : getSelectPageIndex(keys, data, pos, max + 1, page);
        if (next == null || clamp(next, max) === pos) return;
        if (reading) scroll = clamp(next, max); else cursor[tab] = clamp(next, max);
      }
      paint();
    }
    return {
      capturesViewportInput: true, render, invalidate, handleInput, dispose: () => watch?.(),
      set focused(on: boolean) { app.monitor(on); },
    };
  });
}
