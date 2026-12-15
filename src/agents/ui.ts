import { existsSync } from 'node:fs';
import { mkdir, readFile, unlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import {
  CONFIG_DIR_NAME, convertToLlm, type ExtensionAPI, getAgentDir, parseFrontmatter, parseSessionEntries,
  serializeConversation, sessionEntryToContextMessages, SessionManager, withFileMutationQueue,
} from '@earendil-works/pi-coding-agent';
import { isKeyRelease, matchesKey, stripTerminalSequences, truncateToWidth } from '@earendil-works/pi-tui';
import { settings as readSettings } from './profiles.ts';
import { active, summary as details } from './records.ts';
import type { Context, Job, Profile, Settings } from './types.ts';

type API = {
  settings: Settings;
  profiles(): Profile[];
  list(): Job[];
  stop(id: string): boolean;
  steer(id: string, message: string): boolean;
  mention(ctx: Context, handle: string, message: string): Promise<void>;
  detach(): boolean;
};

const label = (job: Job) => job.owner ? job.type : `@${job.alias ?? job.handle ?? job.type}`;
const line = (text: string) => stripTerminalSequences(text).replace(/[\s\p{Cc}]+/gu, ' ');
const slug = (name: string) => name.toLowerCase().replace(/[^\w-]+/g, '-').slice(0, 64).replace(/^-+|-+$/g, '') || 'agent';

// IDs and secondary handles resolve, but show each conversation only once in the picker.
function targets(app: API) {
  const names = new Map<string, string | undefined>();
  for (const p of app.profiles()) if (p.enabled !== false) names.set(slug(p.name), `Start · ${p.description}`);
  const jobs = app.list();
  for (const job of jobs) {
    if (job.owner) continue;
    names.set(job.id, undefined);
    if (job.handle) names.set(job.handle, undefined);
    const name = job.alias ?? job.handle;
    if (name) names.set(name, `${job.status} · ${job.type} · ${job.description}`);
  }
  for (const job of jobs) if (job.owner) names.delete(job.id.toLowerCase());
  names.delete('main');
  return names;
}

function summary(job: Job, settings: Settings) {
  const usage = job.ownUsage ?? job.usage;
  const seconds = Math.round(((job.completedAt ?? Date.now()) - job.startedAt) / 1000);
  return line([
    job.owner && `${label(job.owner)} →`, label(job), job.status, `${seconds}s`, job.lastTool,
    settings.showModel && job.model && `${job.model.id}:${job.thinking ?? 'off'}`,
    usage && `${usage.totalTokens} tokens`,
    settings.showCost && usage?.cost.total && `~$${usage.cost.total.toFixed(4)}`, job.description,
  ].filter(Boolean).join(' '));
}

async function conversation(ctx: Context, job: Job) {
  let manager = job.session?.sessionManager;
  if (!manager && job.sessionFile) {
    const entries = parseSessionEntries(await readFile(job.sessionFile, 'utf8'));
    manager = SessionManager.inMemory(ctx.cwd, undefined, entries);
  }
  const messages = manager?.getBranch(job.session ? undefined : job.sessionLeaf).flatMap(sessionEntryToContextMessages);
  return serializeConversation(convertToLlm(messages ?? job.session?.messages ?? []));
}

async function inspect(ctx: Context, app: API, job: Job) {
  // A resumed job may reuse the ID while a dialog is open. Never control its replacement.
  const current = () => !job.owner && app.list().includes(job);
  const actions = ['Conversation', 'Details & usage'];
  if (!job.owner && active(job)) actions.push('Steer', 'Stop');
  if (!job.owner && active(job) && !job.background && job.detached) actions.push('Detach');
  if (!job.owner && !active(job) && (job.session || job.sessionFile)) actions.push('Resume');
  const action = await ctx.ui.select(summary(job, app.settings), actions);
  if (!action || !actions.includes(action)) return;
  if (action === 'Conversation' || action === 'Details & usage') {
    const { turns, ownUsage, sessionFile, outputFile, result, error } = job;
    const body = action === 'Conversation' ? await conversation(ctx, job)
      : JSON.stringify({ ...details(job, false), turns, ownUsage, sessionFile, outputFile }, null, 2);
    const text = [body, error, !body || action !== 'Conversation' ? result : ''].filter(Boolean).join('\n\n');
    const note = action === 'Conversation' ? 'snapshot, long tool results truncated' : 'snapshot';
    await ctx.ui.editor(`${label(job)} · ${action} (${note}, edits discarded)`, stripTerminalSequences(text));
  } else if (action === 'Stop') {
    if (await ctx.ui.confirm('Stop agent?', job.description) && (!current() || !app.stop(job.id)))
      ctx.ui.notify('Agent no longer running');
  } else if (action === 'Detach') {
    if (!current() || !job.detached || !active(job) || job.background) return ctx.ui.notify('No longer in foreground');
    job.detached();
    ctx.ui.notify(`Sent ${label(job)} to background`);
  } else {
    const message = (await ctx.ui.editor(`${action} ${label(job)}`))?.trim();
    if (!message) return;
    if (!current()) return ctx.ui.notify('Agent changed. Reopen /agents.');
    if (action === 'Resume') await app.mention(ctx, job.alias ?? job.handle ?? job.id, message);
    else ctx.ui.notify(app.steer(job.id, message) ? 'Message sent' : 'Agent no longer running');
  }
}

function markdown({ prompt, path, ...profile }: Profile) {
  const fields = Object.entries(profile).filter(([, value]) => value !== undefined);
  const snake = (key: string) => key.replace(/[A-Z]/g, c => '_' + c.toLowerCase());
  const header = fields.map(([key, value]) => `${snake(key)}: ${JSON.stringify(value)}`);
  return `---\n${header.join('\n')}\n---\n\n${prompt}\n`;
}

function toggle(text: string, enabled: boolean) {
  const opening = /^\uFEFF?---[ \t]*(\r?\n)/;
  const setting = `enabled: ${enabled}`;
  if (!opening.test(text)) return `---\n${setting}\n---\n${text}`;
  const [header] = text.split(/(?<=\n)(?=---)/, 1);
  const key = /^enabled:[ \t]*(?:true|false)\b/im;
  const next = key.test(header) ? header.replace(key, setting) : header.replace(opening, `$&${setting}$1`);
  return next + text.slice(header.length);
}

async function menu(ctx: Context, app: API) {
  const jobs = app.list().toSorted((a, b) => Number(active(b)) - Number(active(a)));
  const fleet = jobs.map((job, i) => `${i + 1}. ${summary(job, app.settings)}`);
  const profiles = app.profiles();
  const rows = profiles.map(p => line(`${p.name}${p.enabled === false ? ' (disabled)' : ''} · ${p.description}`));
  const options = [...fleet, 'Create agent', 'Settings', 'Effective settings', ...rows];
  const page = await ctx.ui.select('Fleet & agent profiles · Esc for @main', options);
  if (!page || !options.includes(page)) return;
  if (fleet.includes(page)) return inspect(ctx, app, jobs[fleet.indexOf(page)]);
  if (page === 'Effective settings') return ctx.ui.editor('Settings (snapshot)', JSON.stringify(app.settings, null, 2));

  const settings = page === 'Settings';
  const profile = profiles[rows.indexOf(page)];
  const source = profile?.path;
  const roots = [getAgentDir()];
  if (ctx.isProjectTrusted()) roots.push(join(ctx.cwd, CONFIG_DIR_NAME), join(ctx.cwd, '.agents'));
  const local = source && roots.some(root => dirname(source) === join(root, 'agents'));
  const actions = profile?.enabled === false ? ['Enable', 'Edit'] : ['Message', 'Disable', 'Edit'];
  if (local) actions.push('Delete');
  const action = profile ? await ctx.ui.select(source ?? `${profile.name} · built-in`, actions) : 'Edit';
  if (!action || !actions.includes(action)) return;
  if (action === 'Message') {
    const handle = slug(profile.name);
    const message = (await ctx.ui.editor(`Message @${handle}`))?.trim();
    if (message && targets(app).has(handle)) await app.mention(ctx, handle, message);
    return;
  }
  const root = local ? dirname(source) : await ctx.ui.select('Save in', roots.slice(0, 2));
  if (!root || (!local && !roots.slice(0, 2).includes(root))) return;
  const name = profile?.name ?? (settings ? 'subagents' : await ctx.ui.input('Agent name'));
  if (!name) return;
  if (!/^[\w-]+$/.test(name) && !local) throw new Error('Use letters, numbers, - or _');
  const file = local ? source : join(root, settings ? 'subagents.json' : `agents/${name}.md`);
  const original = existsSync(file) ? await readFile(file, 'utf8') : undefined;
  if (!settings && !local && original !== undefined) throw new Error(`Already exists: ${file}`);
  const text = original ?? (settings ? '{}' : source ? await readFile(source, 'utf8') : markdown(profile ?? {
    name, description: 'Describe when to delegate here', prompt: 'Write instructions here.',
  }));
  let next: string | undefined;
  if (action === 'Delete') {
    if (!await ctx.ui.confirm('Delete agent?', file)) return;
  } else {
    next = action === 'Edit' ? await ctx.ui.editor(file, text) : toggle(text, action === 'Enable');
    if (next === undefined || next === original) return;
    if (settings) {
      const config = JSON.parse(next);
      if (!config || typeof config !== 'object' || Array.isArray(config)) throw new Error('Expected a JSON object');
    } else parseFrontmatter(next);
  }
  await withFileMutationQueue(file, async () => {
    if (original !== undefined && await readFile(file, 'utf8') !== original) throw new Error(`Changed: ${file}`);
    if (next === undefined) return unlink(file);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, next, { flag: original === undefined ? 'wx' : 'w' });
  });
  if (settings) Object.assign(app.settings, readSettings(ctx.cwd));
  ctx.ui.notify(`Updated ${file}. Use /reload to refresh tools.`);
}

export function ui(pi: ExtensionAPI, app: API) {
  let screen: Context['ui'] | undefined;
  let unsubscribe: (() => void) | undefined;
  let focused = () => true;
  let terminal = false;
  let lastStatus = '', lastRows = '', lastFleet = '';

  function render(jobs: Job[]) {
    if (!screen || (!jobs.length && !lastStatus)) return;
    const { widgetMode, fleetView } = app.settings;
    const foreground = terminal && jobs.some(j => !j.owner && !j.background);
    const hint = foreground ? ' · ctrl+b detach' : '';
    const status = jobs.length ? `${jobs.length} active · /agents${hint}` : '';
    if (status !== lastStatus) {
      screen.setStatus('subagents', status || undefined);
      lastStatus = status;
    }
    const rows = jobs.filter(j => widgetMode === 'all' || (widgetMode === 'background' && j.background));
    const lines = rows.slice(0, 3).map(j => truncateToWidth(summary(j, app.settings), 100));
    const text = lines.join('\n');
    if (text !== lastRows) {
      screen.setWidget('subagents', lines.length ? lines : undefined);
      lastRows = text;
    }
    const prefix = terminal ? '↓ Fleet' : 'Fleet';
    const fleet = fleetView && jobs.length ? line(`${prefix} · @main · ${jobs.map(label).join(' · ')}`) : '';
    if (fleet === lastFleet) return;
    const placement = { placement: 'belowEditor' } as const;
    if (!fleet) screen.setWidget('subagents-fleet', undefined);
    else if (!terminal) screen.setWidget('subagents-fleet', [fleet], placement);
    else screen.setWidget('subagents-fleet', tui => {
      const focus = 'getFocusedComponent' in tui && tui.getFocusedComponent;
      if (typeof focus === 'function') focused = () => 'getText' in (focus.call(tui) ?? {});
      return { render: width => [truncateToWidth(fleet, width)], invalidate() {} };
    }, placement);
    lastFleet = fleet;
  }

  pi.on('session_start', (_, ctx) => {
    if (!ctx.hasUI || screen) return;
    screen = ctx.ui;
    terminal = ctx.mode === 'tui';
    if (!terminal) return;
    unsubscribe = screen.onTerminalInput?.(data => {
      if (!lastStatus || isKeyRelease(data) || !focused()) return;
      if (matchesKey(data, 'ctrl+b') && app.detach()) {
        refresh();
        return { consume: true };
      }
      if (app.settings.fleetView && (matchesKey(data, 'down') || matchesKey(data, 'left')) && !ctx.ui.getEditorText()) {
        void open(ctx);
        return { consume: true };
      }
    });
    screen.addAutocompleteProvider(current => ({
      triggerCharacters: ['@'],
      applyCompletion: current.applyCompletion.bind(current),
      shouldTriggerFileCompletion: current.shouldTriggerFileCompletion?.bind(current),
      async getSuggestions(lines, row, col, options) {
        const files = await current.getSuggestions(lines, row, col, options).catch(() => null);
        const prefix = lines[row].slice(0, col).match(/(?:^|[\s。、？！])(@[\w-]*)$/)?.[1];
        if (!prefix || app.settings.agentMentions === 'off' || options.signal.aborted) return files;
        const query = prefix.slice(1).toLowerCase();
        const items = [...targets(app)].flatMap(([name, description]) => description && name.startsWith(query)
          ? [{ value: `@${name}`, label: `@${name}`, description: line(description) }] : []);
        return items.length ? { prefix, items: [...items, ...(files?.items ?? [])] } : files;
      },
    }));
  });

  pi.on('input', async (event, ctx) => {
    if (ctx.mode !== 'tui' || event.source !== 'interactive' || app.settings.agentMentions === 'off') return;
    if (!event.text.startsWith('@')) return;
    const match = /^@([\w-]+)\s+(\S.*)$/s.exec(event.text.trimEnd());
    if (!match) return;
    const message = match[2];
    let handle = match[1].toLowerCase();
    if (handle === 'main') return { action: 'transform', text: message, images: event.images };
    const names = targets(app);
    if (!names.has(handle)) handle = handle.replace(/^agent-/, '');
    if (!names.has(handle)) return;
    try {
      await app.mention(ctx, handle, message);
      ctx.ui.notify(`Sent to @${handle}`, 'info');
    } catch (error) { ctx.ui.notify(String(error), 'error'); }
    return { action: 'handled' };
  });

  const refresh = () => { if (screen) render(app.list().filter(active)); };
  async function open(ctx: Context) {
    if (!ctx.hasUI) return;
    try { await menu(ctx, app); }
    catch (error) { ctx.ui.notify(String(error), 'error'); }
    refresh();
  }
  pi.registerCommand('agents', { description: 'Manage agents, profiles and settings', handler: (_, ctx) => open(ctx) });
  function dispose() {
    unsubscribe?.();
    unsubscribe = undefined;
    render([]);
    screen = undefined;
    focused = () => true;
  }
  return { refresh, dispose };
}
