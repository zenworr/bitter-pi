import { stripTerminalSequences } from '@earendil-works/pi-tui';
import { short } from '../shared/activity.ts';
import { steeringSession } from './agents.ts';
import { active, away, isLive, resumable, settling } from './records.ts';
import { conversation } from './conversation.ts';
import { duration, pick, settingsPaths, snapshot, statusLabel, type Choice, type Watch } from './menu-view.ts';
import { notify } from '../shared/notify.ts';
import { label, line, role } from './roster.ts';
import type { API } from './ui.ts';
import type { Context, Profile, RecordData, Settings } from './types.ts';

function summary(job: RecordData, settings: Settings) {
  const usage = job.ownUsage ?? job.usage;
  const live = isLive(job) ? job : undefined;
  return line([
    away(job) && (active(job) ? 'Other branch ·' : 'Other branch · result not saved ·'),
    live?.owner && `${label(live.owner)} →`, label(job), role(job), statusLabel(job), job.error?.slice(0, 512), duration(job, Date.now()), live?.lastTool,
    settings.showModel && live?.model && `${live.model.id}:${live.thinking ?? 'off'}`,
    usage && `${short(usage.totalTokens)} tokens`,
    settings.showCost && usage?.cost?.total && `~$${usage.cost.total.toFixed(4)}`, job.description.slice(0, 512),
  ].filter(Boolean).join(' '));
}

function actions(item: RecordData | Profile) {
  if (!('status' in item)) return item.enabled === false ? [] : ['Start agent'];
  const live = isLive(item) ? item : undefined;
  const choices = ['Conversation'];
  if (live?.lineage?.box?.parked && (live.lineage.box.size || live.lineage.children?.size)) choices.push('Stop');
  if (live && (live.owner || away(live))) {
    if (active(live)) choices.push('Stop');
    return choices;
  }
  if (live && active(live)) {
    if (!live.isolated || steeringSession(live)) choices.push('Message');
    choices.push('Stop');
  } else if ((!live || !settling(live)) && resumable(item)) {
    choices.push('Resume');
  }
  return choices;
}

async function inspect(ctx: Context, app: API, job: RecordData, action: string) {
  // A resumed job may reuse the ID while a dialog is open. Never control its replacement.
  const current = () => isLive(job) ? app.list().includes(job) : app.withSaved(app.list()).includes(job);
  const name = line(label(job));
  const changed = 'This agent changed or is no longer available. Nothing was sent. Check its status in /agents.';
  if (action === 'Conversation') {
    await conversation(ctx, job);
  } else if (action === 'Details & usage') {
    await ctx.ui.editor(`${name} · ${action} · snapshot · edits not saved`, stripTerminalSequences(snapshot(job)));
  } else if (action === 'Stop') {
    const target = `${away(job) ? 'Other branch · ' : ''}${name} · ${job.id} · run ${job.invocation ?? 1}`;
    const prompt = active(job) ? 'Stop this run and all agents and jobs it started?'
      : 'Stop the remaining work and discard this agent’s unread messages?';
    if (await ctx.ui.confirm(prompt, line(`${target} · ${job.description.slice(0, 512)}`))
        && (!isLive(job) || !current() || !actions(job).includes('Stop') || !app.stop(job)))
      ctx.ui.notify('Nothing was stopped. This run already ended or changed.');
  } else {
    const available = () => current() && actions(job).includes(action);
    if (!available()) return ctx.ui.notify(changed);
    const message = (await ctx.ui.editor(`${action} ${name}`))?.trim();
    if (!message) return;
    if (!available()) return ctx.ui.notify(changed);
    if (action === 'Resume') await launch(ctx, app, job, message);
    else ctx.ui.notify(app.steer(job.id, message) ? `Message sent to ${name}` : 'Message not sent. This agent cannot receive messages right now. Check its status in /agents.');
  }
}

async function launch(ctx: Context, app: API, item: Profile | RecordData, message: string) {
  try { await app.launch(ctx, item, message); }
  catch (error) { notify(ctx, line(String(error)), 'error'); }
}

async function dialogs(ctx: Context, app: API): Promise<Choice | undefined> {
  const jobs = app.withSaved(app.list()).toSorted((a, b) => Number(active(b)) - Number(active(a)));
  const fleet = jobs.map((job, i) => `${i + 1}. ${summary(job, app.settings)}`);
  const profiles = app.profiles();
  const rows = profiles.map(p => line(`${p.name}${p.enabled === false ? ' (disabled)' : ''} · ${p.description}`));
  const options = [...fleet, 'Settings', ...rows];
  const page = await ctx.ui.select('Agent runs & profiles', options);
  if (!page || !options.includes(page)) return;
  if (page === 'Settings') {
    await ctx.ui.select('Current settings · read-only', [
      ...Object.entries(app.settings).map(([key, value]) => line(`${key}: ${value}`)),
      ...(app.externalSettings ? ['Supplied by host'] : settingsPaths(ctx).map(line)),
    ]);
    return;
  }
  const item = fleet.includes(page) ? jobs[fleet.indexOf(page)] : profiles[rows.indexOf(page)];
  const choices = actions(item);
  if ('status' in item) choices.splice(1, 0, 'Details & usage');
  const title = 'status' in item ? summary(item, app.settings) : line(item.path ?? `${item.name} · ${app.externalSettings ? 'host' : 'built-in'}`);
  const action = await ctx.ui.select(title, choices.length ? choices : ['Close']);
  if (action && choices.includes(action)) return { action, item };
}

export async function menu(ctx: Context, app: API, watch?: Watch) {
  let selected: RecordData | undefined;
  for (;;) {
    const choice = ctx.mode === 'tui' ? await pick(ctx, app, actions, conversation, watch, selected) : await dialogs(ctx, app);
    if (!choice) return;
    const { action, item } = choice;
    if (!('status' in item)) {
      const message = (await ctx.ui.editor(`Task for ${line(item.name)}`))?.trim();
      if (message) await launch(ctx, app, item, message);
      return;
    }
    await inspect(ctx, app, item, action);
    if (ctx.mode !== 'tui' || (action !== 'Message' && action !== 'Stop')) return;
    selected = item;
  }
}
