import type { AsyncLocalStorage } from 'node:async_hooks';
import { closeSync, mkdirSync, openSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { homedir } from 'node:os';
import { setImmediate } from 'node:timers/promises';
import { contentText, type Usage } from '@earendil-works/pi-ai';
import { calculateContextTokens, createAgentSession, SessionManager, type AgentSession, type ModelRuntime } from '@earendil-works/pi-coding-agent';
import { choose } from './profiles.ts';
import { matchesSavedLeaf, readSaved } from './history.ts';
import { inherited } from './prompt.ts';
import { completion } from './records.ts';
import { scope } from './scope.ts';
import type { Bridge, ChildOptions, Job } from './types.ts';

const bridges = new WeakMap<AgentSession, Bridge>();
const closed = new WeakSet<AgentSession>();

export async function shutdown(session?: AgentSession) {
  if (!session || closed.has(session)) return;
  closed.add(session);
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([session.extensionRunner.emit({ type: 'session_shutdown', reason: 'quit' }),
      new Promise(resolve => { timer = setTimeout(resolve, 3000).unref(); })]);
  } catch { /* an incomplete binding still needs disposal */ }
  finally { clearTimeout(timer); session.dispose(); }
}

async function sessions({ ctx, job, settings, resumeFile, cwd }: ChildOptions, defaultDir?: string) {
  const parentSession = ctx.sessionManager.getSessionFile();
  const dir = job.profile.sessionDir;
  const location = dir ? (dir.startsWith('~/') ? join(homedir(), dir.slice(2)) : resolve(cwd, dir))
    : parentSession && settings.sessionLayout === 'per-parent'
      ? join(dirname(parentSession), ctx.sessionManager.getSessionId()) : defaultDir;
  const create = () => SessionManager.create(cwd, location, { parentSession });
  if (!resumeFile) return (job.profile.persistSession ?? (!job.owner && settings.rememberAgents))
    ? create() : SessionManager.inMemory(cwd);
  // open() would initialize a missing or empty file as a fresh conversation.
  const stat = statSync(resumeFile, { throwIfNoEntry: false });
  if (!stat?.isFile() || !stat.size) throw Error('Saved child session is missing or empty.');
  const saved = await readSaved({ file: resumeFile, parent: ctx.sessionManager }, job.controller.signal);
  const { manager: old, leaf } = saved;
  if (job.sessionLeaf && !matchesSavedLeaf(saved, job.sessionLeaf) &&
      !(job.interrupted && old.getBranch().some(e => e.id === job.sessionLeaf))) throw Error('Saved child branch changed.');
  const owner = old.getHeader()?.parentSession;
  if (!owner || owner === parentSession) {
    const opened = SessionManager.open(resumeFile, location);
    if (opened.getSessionId() !== old.getSessionId() || opened.getLeafId() !== leaf?.id) throw Error('Saved child changed during reopen.');
    return opened;
  }
  // Pi's forkFrom names the source as parent; here the new parent owns the copy.
  const copy = SessionManager.create(old.getCwd(), location, { parentSession });
  const file = copy.getSessionFile()!;
  mkdirSync(dirname(file), { recursive: true });
  const fd = openSync(file, 'wx', 0o600);
  try {
    writeFileSync(fd, `${JSON.stringify(copy.getHeader())}\n`);
    for (const entry of old.getEntries()) writeFileSync(fd, `${JSON.stringify(entry)}\n`);
  } finally { closeSync(fd); }
  copy.setSessionFile(file);
  return copy;
}

async function open(o: ChildOptions) {
  const { ctx, job, settings, cwd, resumeFile, customTools } = o;
  const { signal } = job.controller;
  const { bind, narrow, ...loader } = await scope(o);
  signal.throwIfAborted();
  const manager = await sessions(o, process.env.PI_CODING_AGENT_SESSION_DIR ?? loader.settingsManager.getSessionDir());
  signal.throwIfAborted();
  if (resumeFile && (job.profile.model || settings.scopeModels)) {
    const pin = typeof job.profile.model === 'string' && choose(ctx, job.profile, undefined, settings, undefined, o.config);
    let entry = manager.getLeafEntry();
    while (entry) {
      if (entry.type === 'model_change') {
        job.model = choose(ctx, job.profile, undefined, settings, { provider: entry.provider, id: entry.modelId }, o.config);
        break;
      }
      if ((!pin || pin.api !== 'pi-virtual') && entry.type === 'message' && entry.message.role === 'assistant') {
        job.model = choose(ctx, job.profile, undefined, settings, { provider: entry.message.provider, id: entry.message.model }, o.config);
        break;
      }
      entry = entry.parentId ? manager.getEntry(entry.parentId) : undefined;
    }
    if (!entry) throw Error('Cannot verify saved agent model.');
  }
  // Binding can append a new name, model or effort. Don't advance the saved leaf on a rejected resume.
  const appended = additions(manager);
  const persist = manager._persist;
  const staged: Parameters<typeof persist>[0][] = [];
  if (resumeFile) manager._persist = entry => { staged.push(entry); };
  // Pi exposes the provider runtime only via its registry facade. Reuse it even on isolated launches.
  const modelRuntime = (ctx.modelRegistry as unknown as { runtime: ModelRuntime }).runtime;
  const { session, modelFallbackMessage } = await createAgentSession({ ...loader, customTools, modelRuntime,
    cwd, sessionManager: manager, model: resumeFile ? undefined : job.model,
    thinkingLevel: resumeFile ? undefined : job.thinking });
  if (signal.aborted || modelFallbackMessage) {
    session.dispose();
    throw Error(modelFallbackMessage || 'Agent stopped before startup.');
  }
  try {
    const bridge = bind(session);
    if (bridge) bridges.set(session, bridge);
    const cacheRetention = job.profile.cacheRetention ?? settings.cacheRetention;
    if (cacheRetention !== 'inherit') {
      const stream = session.agent.streamFunction;
      session.agent.streamFunction = (m, c, opts) => stream(m, c, { cacheRetention, ...opts });
    }
    if (!resumeFile) session.setSessionName(`subagent-${job.type}#${job.id.slice(0, 8)}`);
    await session.bindExtensions({ onError: e => ctx.ui.notify(e.error, 'warning') });
    signal.throwIfAborted();
    if ((job.profile.model || settings.scopeModels) && (!session.model || session.model.provider !== job.model?.provider ||
      session.model.id !== job.model.id || (Array.isArray(job.profile.model) && session.model.api === 'pi-virtual')))
      throw Error('Agent session did not select the authorized model.');
    narrow(session);
    if (resumeFile) {
      manager._persist = persist;
      for (const entry of staged) manager._persist(entry);
    }
    return { session, appended };
  } catch (error) { await shutdown(session); throw error; }
}

// Pi reports manual/auto summaries, boundary drafts, standalone usage and messages
// through different events. Read each committed entry once, including bind-time work.
function additions(manager: SessionManager) {
  let count = manager.getEntryCount(), leaf = manager.getLeafId();
  return () => {
    const end = manager.getEntryCount();
    if (end === count) return;
    const entries = [];
    let id = manager.getLeafId();
    while (id && entries.length < end - count) {
      const entry = manager.getEntry(id)!;
      entries.push(entry);
      id = entry.parentId;
    }
    // Only a branch change can put new entries outside the current leaf's ancestry.
    const added = id === leaf && entries.length === end - count ? entries.reverse() : manager.getEntries().slice(count);
    count = end;
    leaf = manager.getLeafId();
    return added;
  };
}

interface Hooks {
  child: AsyncLocalStorage<boolean>;
  ready(): void;
  children(): Job[];
  usage(value: Usage, provider: string, model: string): void;
  compact(reason: string, tokensBefore: number): void;
}

// Abort during a slow preflight must not start a provider request after the hook returns.
function guardRequests(session: AgentSession, job: Job, scoped: boolean) {
  const { signal: stop } = job.controller;
  const agent = session.agent, original = agent.transformContext, prepare = agent.prepareRequest;
  const expected = job.profile.model || scoped ? job.model : undefined;
  const matches = (m: Job['model']) => !expected || (m?.provider === expected.provider && m.id === expected.id && m.api === expected.api);
  // Check the selection before virtual routing and the effective physical model after it.
  const checked: NonNullable<typeof prepare> = async (request, signal) => {
    stop.throwIfAborted();
    if (!matches(session.model)) throw Error('Agent model changed outside the selected profile.');
    const update = await prepare?.(request, signal);
    if (expected?.api !== 'pi-virtual' && !matches(update?.model ?? request.model))
      throw Error('Agent request routed to a different model.');
    return update || undefined;
  };
  if (expected) agent.prepareRequest = checked;
  const guard: NonNullable<typeof original> = async (messages, signal) => {
    stop.throwIfAborted();
    const result = original ? await original(messages, signal) : messages;
    stop.throwIfAborted();
    return result;
  };
  agent.transformContext = guard;
  return async () => {
    if (agent.transformContext === guard) agent.transformContext = original;
    if (agent.prepareRequest === checked) agent.prepareRequest = prepare;
    if (expected && !matches(session.model)) {
      await session.setModel(expected);
      if (job.thinking) session.setThinkingLevel(job.thinking);
    }
  };
}

async function drive(o: ChildOptions, task: string, hooks: Hooks) {
  const { job, settings } = o, { signal } = job.controller;
  signal.throwIfAborted();
  const fresh = !job.session;
  const { session, appended } = job.session ? { session: job.session, appended: additions(job.session.sessionManager) }
    : await hooks.child.run(true, () => open(o));
  if (signal.aborted) { if (fresh) await shutdown(session); return; }
  job.session = session;
  job.sessionFile = session.sessionFile;
  job.model = session.model;
  job.thinking = session.thinkingLevel;
  const bridge = bridges.get(session);
  let grace: NodeJS.Timeout | undefined, clock: NodeJS.Timeout | undefined;
  const atCap = () => job.maxTurns && job.turns >= job.maxTurns + settings.graceTurns;
  let delta = '', progress = '';
  let answer: string | undefined;
  const delivered = new Set<Job>();
  function limit(kind: 'time' | 'turns') {
    if (job.limit || signal.aborted) return;
    job.limit = kind;
    void session.steer(`${kind === 'time' ? 'Time' : 'Turn'} limit reached. Finish now.`).catch(() => {});
  }
  if (job.maxMinutes) clock = setTimeout(() => {
    limit('time');
    grace = setTimeout(() => job.controller.abort(), 60_000).unref();
  }, Math.min(job.maxMinutes * 60_000, 2 ** 31 - 1)).unref();
  let selected = session.model, physical = selected;
  function meter() {
    const entries = appended();
    if (!entries) return;
    for (const entry of entries) {
      const message = entry.type === 'message' ? entry.message : undefined;
      const value = message?.role === 'assistant' || message?.role === 'toolResult' ? message.usage
        : 'usage' in entry ? entry.usage : undefined;
      if (!value) continue;
      const tokens = calculateContextTokens(value);
      if (Number.isSafeInteger(tokens) && tokens > 0) job.runTokens = (job.runTokens ?? 0) + tokens;
      const usage = value.totalTokens === tokens ? value : { ...value, totalTokens: tokens };
      if (entry.type === 'usage') hooks.usage(usage, entry.provider, entry.model);
      else if (message?.role === 'assistant') hooks.usage(usage, message.provider, message.responseModel ?? message.model);
      else {
        // Tool results and summaries carry no model identity in Pi's session format.
        const model = session.model ?? job.model!;
        hooks.usage(usage, model.provider, model.id);
      }
    }
  }
  const off = session.subscribe(e => {
    if (job.abandoned) return;
    if (e.type !== 'message_update') {
      meter();
      if (selected !== session.model) {
        selected = session.model;
        job.contextPercent = undefined;
      }
    }
    if (e.type === 'tool_execution_start') {
      job.toolUses++; job.runTools = (job.runTools ?? 0) + 1; job.lastTool = e.toolName;
    }
    if (e.type === 'turn_start') {
      // A completed answer on the last allowed turn needs no wrap-up request.
      if (atCap()) {
        job.limit ??= 'turns';
        job.controller.abort();
        return;
      }
      answer = undefined;
      job.lastTool = undefined;
    }
    if (e.type === 'message_start' && e.message.role === 'assistant') {
      delta = '';
      if (!physical || physical.provider !== e.message.provider || physical.id !== e.message.model) job.contextPercent = undefined;
    }
    if (e.type === 'message_update' && e.assistantMessageEvent.type === 'text_delta') delta += e.assistantMessageEvent.delta;
    if (e.type === 'turn_end') {
      job.turns++;
      if (settings.graceTurns && job.turns === job.maxTurns && job.modelStopReason === 'toolUse') limit('turns');
    }
    if (e.type === 'compaction_end' && !e.aborted && e.result) {
      job.contextPercent = undefined;
      hooks.compact(e.reason, e.result.tokensBefore);
    }
    if (e.type === 'agent_settled' && e.aborted) job.error ??= 'Agent run was aborted';
    if (e.type !== 'message_end') return;
    const m = e.message;
    if (m.role !== 'assistant') return;
    // A virtual selection's window is not the window of the model that answered.
    physical = selected?.api === 'pi-virtual' ? session.modelRuntime.getPhysicalModel(m.provider, m.model) : selected;
    const capacity = physical && physical.provider === m.provider && physical.id === m.model ? physical.contextWindow : 0;
    const tokens = m.usage ? calculateContextTokens(m.usage) : 0;
    const valid = Number.isSafeInteger(tokens) && tokens > 0;
    if (!Number.isSafeInteger(capacity) || capacity <= 0) job.contextPercent = undefined;
    else if (valid && m.stopReason !== 'error' && m.stopReason !== 'aborted') job.contextPercent = tokens / capacity * 100;
    const text = contentText(m.content, '').trim();
    const calls = m.content.some(b => b.type === 'toolCall');
    // Even an empty stop supersedes progress. Only interrupted turns can fall back to it.
    answer = m.stopReason === 'stop' && !calls ? text : undefined;
    progress = answer ?? (text || delta.trim() || progress);
    job.modelStopReason = m.stopReason;
    job.error = m.stopReason === 'error' ? m.errorMessage || 'provider error with no output'
      : m.stopReason === 'length' ? 'run hit the output token limit; answer truncated'
      : m.stopReason === 'aborted' ? m.errorMessage || 'Request was aborted'
      : m.stopReason === 'toolUse' && !calls ? 'run ended before the tool returned a result' : undefined;
    delta = '';
  });
  const restore = guardRequests(session, job, settings.scopeModels);
  function partial() {
    const text = delta.trim() || progress;
    if (text) { job.result = text; job.partial = true; }
  }
  // Capture evidence even if the SDK doesn't settle before the cancellation deadline.
  const onAbort = () => { partial(); bridge?.close(); };
  signal.addEventListener('abort', onAbort, { once: true });
  try {
    bridge?.open();
    hooks.ready();
    signal.throwIfAborted();
    const prefix = fresh && job.isolated && job.parentHistory ? inherited(job) : '';
    const start = session.prompt(prefix + task, { expandPromptTemplates: false });
    for (const message of job.steering.splice(0)) {
      void session.steer(message).catch(e => o.ctx.ui.notify(String(e), 'warning'));
    }
    await start;
    // Pi settles the child prompt before detached grandchildren or Jobs may be ready.
    while (!signal.aborted && !job.error && !atCap()) {
      const wake = bridge?.poll();
      if (wake && 'message' in wake) { await session.sendCustomMessage(wake.message, { triggerTurn: true }); continue; }
      const kids = hooks.children();
      // A notice is not a read. Live resumes share the owner's ID, not its Job.
      const ready = kids.filter(k => k.owner === job && k.background && k.settled && !k.consumed && !delivered.has(k));
      if (ready.length) {
        for (const k of ready) delivered.add(k);
        await session.sendCustomMessage(completion(ready), { triggerTurn: true });
        continue;
      }
      if (session.getSteeringMessages().length) {
        await session.prompt(session.clearQueue().steering.join('\n\n'), { expandPromptTemplates: false });
        continue;
      }
      const waits = kids.filter(k => !k.settled).map(k => k.done);
      if (wake) waits.push(wake.changed);
      if (!waits.length) break;
      const changed = Promise.withResolvers<void>();
      const onQueue = session.subscribe(e => { if (e.type === 'queue_update' && e.steering.length) changed.resolve(); });
      const keepAlive = wake && setInterval(() => {}, 2 ** 31 - 1);
      const stop = () => changed.resolve();
      signal.addEventListener('abort', stop);
      try { await Promise.race([...waits, changed.promise]); }
      finally { onQueue(); clearInterval(keepAlive); signal.removeEventListener('abort', stop); }
    }
    if (!signal.aborted && !job.error) {
      if (answer) job.result = answer;
      else job.error = 'Agent ended without a final answer.';
    }
  } finally {
    off(); clearTimeout(clock); clearTimeout(grace);
    if (!job.abandoned) {
      meter();
      if (!job.result) partial();
    }
    if (signal.aborted || job.error) session.clearQueue();
    signal.removeEventListener('abort', onAbort);
    if (!signal.aborted) bridge?.close();
    await restore();
  }
}

export async function run(o: ChildOptions, task: string, hooks: Hooks) {
  const j = o.job, { signal } = j.controller;
  let timer: NodeJS.Timeout | undefined;
  const deadline = Promise.withResolvers<void>();
  function stop() {
    if (j.session) void j.session.abort().catch(() => {});
    timer = setTimeout(deadline.resolve, 5000).unref();
  }
  // Yield during fan-out rather than delaying every child tool or token.
  if (!j.session) await setImmediate(undefined, { signal });
  signal.addEventListener('abort', stop, { once: true });
  let finished = false;
  const work = drive(o, task, hooks).finally(() => { finished = true; });
  try {
    await Promise.race([work, deadline.promise]);
    if (!finished) j.abandoned = work.catch(() => {});
  } finally {
    signal.removeEventListener('abort', stop);
    clearTimeout(timer);
    await o.resetHistory();
  }
}
