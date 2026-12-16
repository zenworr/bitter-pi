import { existsSync } from 'node:fs';
import { mkdir, readFile, unlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import {
  CONFIG_DIR_NAME, convertToLlm, getAgentDir, parseFrontmatter, parseSessionEntries,
  serializeConversation, sessionEntryToContextMessages, SessionManager, withFileMutationQueue,
} from '@earendil-works/pi-coding-agent';
import { stripTerminalSequences } from '@earendil-works/pi-tui';
import { settings as readSettings } from './profiles.ts';
import { active, summary as details } from './records.ts';
import { label, line, slug, targets, type API } from './ui.ts';
import type { Context, Job, Profile, Settings } from './types.ts';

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

export async function menu(ctx: Context, app: API) {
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
  if (settings) Object.assign(app.settings, readSettings(ctx.cwd, ctx.isProjectTrusted()));
  ctx.ui.notify(`Updated ${file}. Use /reload to refresh tools.`);
}
