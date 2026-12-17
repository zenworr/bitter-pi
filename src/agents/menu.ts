import { existsSync } from 'node:fs';
import { mkdir, readFile, unlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import {
  CONFIG_DIR_NAME, getAgentDir, parseFrontmatter, withFileMutationQueue,
} from '@earendil-works/pi-coding-agent';
import { stripTerminalSequences } from '@earendil-works/pi-tui';
import { settings as readSettings } from './profiles.ts';
import { elapsed, short } from '../shared/activity.ts';
import { active } from './records.ts';
import { conversation } from './conversation.ts';
import { pick, snapshot, type Choice, type Watch } from './menu-view.ts';
import { label, line, slug, targets, type API } from './ui.ts';
import type { Context, Job, Profile, Settings } from './types.ts';

function summary(job: Job, settings: Settings) {
  const usage = job.ownUsage ?? job.usage;
  const duration = elapsed((job.completedAt ?? Date.now()) - job.startedAt);
  return line([
    job.owner && `${label(job.owner)} →`, label(job), job.status, duration, job.lastTool,
    settings.showModel && job.model && `${job.model.id}:${job.thinking ?? 'off'}`,
    usage && `${short(usage.totalTokens)} tokens`,
    settings.showCost && usage?.cost?.total && `~$${usage.cost.total.toFixed(4)}`, job.description.slice(0, 512),
  ].filter(Boolean).join(' '));
}

function localFile(path: string | undefined, roots: string[]) {
  return path && roots.some(root => dirname(path) === join(root, 'agents'));
}

function actions(item: Job | Profile, roots: string[]) {
  if (!('status' in item)) {
    const options = item.enabled === false ? ['Enable', 'Edit'] : ['Message', 'Disable', 'Edit'];
    if (localFile(item.path, roots)) options.push('Delete');
    return options;
  }
  const job = item;
  const actions = ['Conversation'];
  if (!job.owner && active(job)) actions.push('Steer', 'Stop');
  if (!job.owner && active(job) && !job.background && job.detached) actions.push('Detach');
  if (!job.owner && !active(job) && !job.worktreeLost && !job.abandoned && job.settled !== false && (job.session || job.sessionFile)) actions.push('Resume');
  return actions;
}

async function inspect(ctx: Context, app: API, job: Job, action: string) {
  // A resumed job may reuse the ID while a dialog is open. Never control its replacement.
  const current = () => !job.owner && app.list().includes(job);
  const name = line(label(job));
  if (action === 'Conversation') {
    await conversation(ctx, job);
  } else if (action === 'Details & usage') {
    await ctx.ui.editor(`${name} · ${action} (snapshot, edits discarded)`, stripTerminalSequences(snapshot(job)));
  } else if (action === 'Stop') {
    if (await ctx.ui.confirm('Stop agent?', line(`${name} · ${job.description.slice(0, 512)}`)) && (!current() || !app.stop(job.id)))
      ctx.ui.notify('Agent no longer running');
  } else if (action === 'Detach') {
    if (!current() || !job.detached || !active(job) || job.background) return ctx.ui.notify('No longer in foreground');
    job.detached();
    ctx.ui.notify(`Sent ${name} to background`);
  } else {
    const message = (await ctx.ui.editor(`${action} ${name}`))?.trim();
    if (!message) return;
    if (!current()) return ctx.ui.notify('Agent changed. Reopen /agents.');
    if (action === 'Resume') await app.mention(ctx, job.id, message);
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

async function dialogs(ctx: Context, app: API, roots: string[]): Promise<Choice | undefined> {
  const jobs = app.list().toSorted((a, b) => Number(active(b)) - Number(active(a)));
  const fleet = jobs.map((job, i) => `${i + 1}. ${summary(job, app.settings)}`);
  const profiles = app.profiles();
  const rows = profiles.map(p => line(`${p.name}${p.enabled === false ? ' (disabled)' : ''} · ${p.description}`));
  const options = [...fleet, 'Create agent', 'Settings', 'Effective settings', ...rows];
  const page = await ctx.ui.select('Fleet & agent profiles · Esc for @main', options);
  if (!page || !options.includes(page)) return;
  if (page === 'Effective settings') {
    await ctx.ui.editor('Settings (snapshot)', JSON.stringify(app.settings, null, 2));
    return;
  }
  const item = fleet.includes(page) ? jobs[fleet.indexOf(page)] : profiles[rows.indexOf(page)];
  if (!item) return { action: 'Edit', settings: page === 'Settings' };
  const choices = actions(item, roots);
  if ('status' in item) choices.splice(1, 0, 'Details & usage');
  const title = 'status' in item ? summary(item, app.settings) : line(item.path ?? `${item.name} · built-in`);
  const action = await ctx.ui.select(title, choices);
  if (action && choices.includes(action)) return { action, item };
}

export async function menu(ctx: Context, app: API, watch?: Watch) {
  const roots = [getAgentDir()];
  if (ctx.isProjectTrusted()) roots.push(join(ctx.cwd, CONFIG_DIR_NAME), join(ctx.cwd, '.agents'));
  const choice = ctx.mode === 'tui' ? await pick(ctx, app, item => actions(item, roots), conversation, watch)
    : await dialogs(ctx, app, roots);
  if (!choice) return;
  const { action, item, settings } = choice;
  if (item && 'status' in item) return inspect(ctx, app, item, action);
  const profile = item;
  const source = profile?.path;
  const local = source && localFile(source, roots);
  if (action === 'Message' && profile && profile.enabled !== false) {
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
    if (!await ctx.ui.confirm('Delete agent?', line(file))) return;
  } else {
    next = action === 'Edit' ? await ctx.ui.editor(line(file), text) : toggle(text, action === 'Enable');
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
  if (settings) Object.assign(app.settings, readSettings(ctx.cwd, ctx.isProjectTrusted()));
  ctx.ui.notify(`Updated ${line(file)}. Use /reload to refresh tools.`);
}
