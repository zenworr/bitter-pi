import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { SessionManager, createEventBus } from '@earendil-works/pi-coding-agent';
import jobs from '../../extensions/jobs.ts';
import { listing } from '../shared/listing.mjs';
import { REQUEST } from '../../src/jobs/status.ts';

// Real Bash processes and session entries. Drive the extension lifecycle without
// a model; hold automatic delivery while testing explicit readers.
export async function setup(t, overrides = {}) {
  const cwd = await mkdtemp(join(tmpdir(), 'bitter-jobs-'));
  const commands = new Map(), handlers = new Map(),
    tools = new Map(),
    sent = [];
  const manager = SessionManager.inMemory(cwd);
  const notices = [], targets = [];
  const ctx = { cwd, hasUI: true, sessionManager: manager, isProjectTrusted: () => false, isIdle: () => false, hasPendingMessages: () => false, ...overrides,
    ui: { getEditorText: () => '', notify: message => notices.push(message), ...overrides.ui } };
  const events = createEventBus();
  const pi = {
    events, getCommands: () => [], registerMessageRenderer() {},
    registerCommand(name, command) { commands.set(name, command); },
    registerTool: t => tools.set(t.name, t),
    sendMessage(m) {
      sent.push(m);
    },
    on(k, h) {
      let list = handlers.get(k);
      if (!list) handlers.set(k, (list = new Set()));
      list.add(h);
      return () => list.delete(h);
    },
  };
  jobs(pi);
  const emit = async (k, e = {}) => {
    let r;
    for (const h of [...(handlers.get(k) ?? [])]) r = (await h(e, ctx)) ?? r;
    return r;
  };
  await emit('session_start');
  let hub;
  events.emit('bitter-pi:processes', { manager, accept: value => { hub = value; } });
  t.after(async () => {
    try { await emit('session_shutdown'); }
    finally { await rm(cwd, { force: true, recursive: true }); }
    if (notices.length) {
      const details = targets.map(target => target.view(false))
        .filter(job => job.state !== 'finished' || job.reason === 'cleanup_error')
        .map(({ id, state, reason, error, signal, exitCode }) => ({ id, state, reason, error, signal, exitCode }));
      throw Error(`${notices.join('\n')} ${JSON.stringify(details)}`);
    }
  });
  const call = async (name, args, dir = cwd, signal) => {
    const result = await tools.get(name).execute('test', args, signal, undefined, { ...ctx, cwd: dir });
    // Shutdown clears discovery before reporting a cleanup failure.
    if (name === 'job_run') targets.push(hub.jobs.target(result.structuredContent.id, hub.root));
    return result.structuredContent;
  };
  const read = async (id, timeout_ms = 0, signal) =>
    (await call('wait', { completionOf: id, timeout_ms }, cwd, signal)).results[0];
  return {
    cwd,
    call,
    read,
    tools,
    emit,
    ctx,
    events,
    manager,
    hub,
    sent,
    handlers, commands,
    end: id => read(id, 5000),
    cancel: id => call('stop', { id }),
    start: async (command, opts = {}) => (await call('job_run', { command, ...opts })).id,
    send: (to, input, signal) => call('send', { to, input }, cwd, signal),
    rows: async () => listing(await call('processes', {})),
    snapshot() {
      let value;
      events.emit(REQUEST, {
        sessionId: manager.getSessionId(),
        respond: r => {
          value = r;
        },
      });
      return value;
    },
    warm: overrides => emit('cache_warming_decision', {
      action: 'stop', continuationProbability: 0.15, missCost: 0.125, warmCost: 0.025, ...overrides,
    }),
  };
}
