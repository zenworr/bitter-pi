import { closeSync, constants, fstatSync, openSync, readSync, statSync, unlinkSync, writeFileSync, writeSync, type Stats } from 'node:fs';
import { mkdir, open as openFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { contentText, type Usage } from '@earendil-works/pi-ai';
import { calculateContextTokens, createAgentSession, SessionManager, type AgentSession, type ModelRegistry, type ModelRuntime } from '@earendil-works/pi-coding-agent';
import { choose } from './profiles.ts';
import { matchesSavedLeaf, readSaved } from './history.ts';
import { inherited } from './prompt.ts';
import { scope } from './scope.ts';
import { inChild } from '../shared/children.ts';
import type { ChildOptions, Job } from './types.ts';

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

async function sessions({ ctx, job, settings, resumeFile, cwd }: ChildOptions) {
  const parentSession = ctx.sessionManager.getSessionFile();
  // Without a saved parent, Pi would list a child as a standalone conversation.
  const location = parentSession && join(dirname(parentSession), ctx.sessionManager.getSessionId());
  if (!resumeFile) {
    const save = job.profile.persistSession ?? (!job.owner && settings.rememberAgents);
    return { manager: location && save ? SessionManager.create(cwd, location, { parentSession }) : SessionManager.inMemory(cwd) };
  }
  // open() would initialize a missing or empty file as a fresh conversation.
  const stat = statSync(resumeFile, { throwIfNoEntry: false });
  if (!stat?.isFile() || !stat.size) throw Error('Saved child session is missing or empty.');
  const saved = await readSaved({ file: resumeFile, parent: ctx.sessionManager }, job.controller.signal);
  const { manager: old } = saved;
  const owner = old.getHeader()?.parentSession;
  // A fork can end at an old running checkpoint. Only the original parent
  // can recover progress written past an interrupted record.
  if (job.sessionLeaf && !matchesSavedLeaf(saved, job.sessionLeaf) &&
      !(job.interrupted && owner === parentSession && old.getBranch().some(e => e.id === job.sessionLeaf)))
    throw Error('Saved child branch changed.');
  if (!location) return { manager: old };
  // Bind against the already validated in-memory history. Pi's forkFrom would
  // name the source as parent; here the new parent owns the copy.
  const fork = !!owner && owner !== parentSession;
  const disk = SessionManager.create(old.getCwd(), location, { parentSession });
  const file = fork ? disk.getSessionFile()! : resumeFile;
  const { manager, activate } = stage(old, disk, file, fork);
  const pending = additions(manager);
  const { signal } = job.controller;
  return { manager, async commit() {
    if (!fork) {
      activate(append(file, pending()?.map(line).join('') ?? '', stat, true));
      return;
    }
    // The verified snapshot belongs to this fork. Later cache charges to the
    // original child neither belong here nor invalidate the snapshot.
    await mkdir(dirname(file), { recursive: true });
    const handle = await openFile(file, 'wx', 0o600);
    try {
      const entries = old.getEntries(), extra = additions(old);
      function* lines() {
        let chunk = line(disk.getHeader());
        for (const entry of entries) {
          chunk += line(entry);
          if (chunk.length >= 262144) { yield chunk; chunk = ''; }
        }
        if (chunk) yield chunk;
      }
      await handle.writeFile(lines(), { signal });
      signal.throwIfAborted();
      for (const entry of extra() ?? []) writeFileSync(handle.fd, line(entry));
      activate(fstatSync(handle.fd));
    } catch (error) { unlinkSync(file); throw error; }
    finally { await handle.close(); }
  } };
}

const line = (entry: unknown) => `${JSON.stringify(entry)}\n`;

// Check the opened descriptor on every append. A partial write leaves the
// expected length unchanged: refuse further writes, never truncate a rival.
function append(file: string, rows: string, expected: Stats, initial = false) {
  const fd = openSync(file, constants.O_APPEND | constants.O_RDWR);
  try {
    const now = fstatSync(fd);
    if (expected.dev !== now.dev || expected.ino !== now.ino || expected.size !== now.size ||
        (initial && expected.ctimeMs !== now.ctimeMs))
      throw Error(initial ? 'Saved child changed during reopen.' : 'Saved child changed during execution.');
    if (initial) {
      const last = Buffer.alloc(1);
      readSync(fd, last, 0, 1, now.size - 1);
      if (last[0] !== 10) rows = '\n' + rows;
    }
    if (rows) {
      const bytes = Buffer.from(rows);
      if (writeSync(fd, bytes) !== bytes.length) throw Error('Incomplete child session write.');
      now.size += bytes.length;
    }
    return now;
  } finally { closeSync(fd); }
}

// Child sessions only append or navigate; no /new or /switch. Pi creates the
// entries and indexes. Keep the very same objects through bind and all turns,
// without a second synchronous parse or allocating a wrapper on each lookup.
export function stage(current: SessionManager, disk: SessionManager, file: string, fork: boolean) {
  type Key = Exclude<keyof SessionManager, `_${string}`>;
  const methods = new Map<Key, (...args: unknown[]) => unknown>([['getSessionFile', () => file]]);
  const metadata = new Set<Key>(['getSessionDir', 'getCustomSessionDir', 'usesDefaultSessionDir', 'isPersisted']);
  if (fork) { metadata.add('getSessionId'); metadata.add('getHeader'); }
  let live: Stats | undefined, writing = false;
  const manager = new Proxy(disk, {
    get(target, key: Key) {
      const cached = methods.get(key);
      if (cached) return cached;
      if (typeof key !== 'string' || typeof target[key] !== 'function') return target[key];
      const writes = key.startsWith('append') || key === 'branchWithSummary';
      const meta = metadata.has(key);
      const call = (...args: unknown[]) => {
        if (meta) return Reflect.apply(disk[key], disk, args);
        if (!live || !writes) return Reflect.apply(current[key], current, args);
        if (writing) throw Error('Recursive child session append.');
        const before = current.getLeafId(), count = current.getEntryCount();
        const result = Reflect.apply(current[key], current, args);
        writing = true;
        try {
          if (current.getEntryCount() !== count + 1) throw Error(`Unexpected Pi session write: ${key}`);
          live = append(file, line(current.getLeafEntry()), live);
        } catch (error) {
          // Reindex only on failure; preserve all previously handed-out entries.
          const entries = current.getEntries();
          entries.length = count;
          current = SessionManager.inMemory(current.getCwd(), undefined, [current.getHeader()!, ...entries]);
          if (before) current.branch(before); else current.resetLeaf();
          throw error;
        } finally { writing = false; }
        return result;
      };
      methods.set(key, call);
      return call;
    },
  });
  return { manager, activate(checkpoint: Stats) { live = checkpoint; } };
}

// Pi 1.10 compatibility exception: ExtensionContext has no public runtime or
// stateful virtual router. Never fall back to another catalog or credentials.
function parentRuntime(registry: ModelRegistry) {
  const { runtime } = registry as unknown as { runtime?: ModelRuntime };
  // Extension loaders can use another SDK module instance than the host.
  if (!runtime || typeof runtime.getModel !== 'function' || typeof runtime.resolveModel !== 'function' ||
      typeof runtime.getPhysicalModel !== 'function' || typeof runtime.streamSimple !== 'function' ||
      typeof runtime.hasConfiguredAuth !== 'function' || typeof runtime.getAuth !== 'function')
    throw Error('Cannot share the parent model runtime. Use Pi 1.10.0 or update Bitter Pi.');
  return runtime;
}

async function open(o: ChildOptions) {
  const { ctx, job, cwd, resumeFile, customTools } = o;
  const { signal } = job.controller;
  const { bind, narrow, ...loader } = await scope(o);
  signal.throwIfAborted();
  const { manager, commit } = await sessions(o);
  signal.throwIfAborted();
  if (resumeFile && job.profile.model) {
    const pin = typeof job.profile.model === 'string' && choose(ctx, job.profile, undefined);
    let entry = manager.getLeafEntry();
    while (entry) {
      if (entry.type === 'model_change') {
        job.model = choose(ctx, job.profile, undefined, { provider: entry.provider, id: entry.modelId });
        break;
      }
      if ((!pin || pin.api !== 'pi-virtual') && entry.type === 'message' && entry.message.role === 'assistant') {
        job.model = choose(ctx, job.profile, undefined, { provider: entry.message.provider, id: entry.message.model });
        break;
      }
      entry = entry.parentId ? manager.getEntry(entry.parentId) : undefined;
    }
    if (!entry) throw Error('Cannot verify saved agent model.');
  }
  // Binding can append a new name, model or effort. Don't advance the saved leaf on a rejected resume.
  const appended = additions(manager);
  const modelRuntime = parentRuntime(ctx.modelRegistry);
  const { session, modelFallbackMessage } = await createAgentSession({ ...loader, customTools, modelRuntime,
    cwd, sessionManager: manager, model: resumeFile ? undefined : job.model,
    thinkingLevel: resumeFile ? undefined : job.thinking });
  if (signal.aborted || modelFallbackMessage) {
    session.dispose();
    throw Error(modelFallbackMessage || 'Agent stopped before startup.');
  }
  try {
    bind(session);
    if (!resumeFile) session.setSessionName(`subagent-${job.type}#${job.id.slice(0, 8)}`);
    await session.bindExtensions({ onError: e => ctx.ui.notify(e.error, 'warning') });
    signal.throwIfAborted();
    if (job.profile.model && (!session.model || session.model.provider !== job.model?.provider ||
      session.model.id !== job.model.id || (Array.isArray(job.profile.model) && session.model.api === 'pi-virtual')))
      throw Error('Agent session did not select the authorized model.');
    narrow(session);
    if (commit) await commit();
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
  ready(): void;
  usage(value: Usage, provider: string, model: string): void;
}

// Abort during a slow preflight must not start a provider request after the hook returns.
function guardRequests(session: AgentSession, job: Job) {
  const { signal: stop } = job.controller;
  const agent = session.agent, original = agent.transformContext, prepare = agent.prepareRequest;
  const expected = job.profile.model ? job.model : undefined;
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
  const { job } = o, { signal } = job.controller;
  signal.throwIfAborted();
  const fresh = !job.session;
  const { session, appended } = job.session ? { session: job.session, appended: additions(job.session.sessionManager) }
    : await inChild(() => open(o));
  if (signal.aborted) { if (fresh) await shutdown(session); return; }
  job.session = session;
  job.sessionFile = session.sessionFile;
  job.model = session.model;
  job.thinking = session.thinkingLevel;
  let grace: NodeJS.Timeout | undefined, clock: NodeJS.Timeout | undefined;
  let delta = '', progress = '';
  let answer: string | undefined;
  if (job.maxMinutes) clock = setTimeout(() => {
    if (signal.aborted) return;
    job.limit = 'time';
    session.agent.steer({ role: 'custom', customType: 'subagent-time-limit', display: true, timestamp: Date.now(),
      content: 'Your time limit has been reached. This run will stop in one minute.' });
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
      if (answer) {
        (job.earlierAnswers ??= []).push(answer);
        // Cancellation during compaction may have captured this answer as partial.
        job.result = undefined;
        progress = '';
      }
      answer = undefined;
      job.lastTool = undefined;
    }
    if (e.type === 'message_start' && e.message.role === 'assistant') {
      job.model = session.model;
      job.thinking = session.thinkingLevel;
      delta = '';
      if (!physical || physical.provider !== e.message.provider || physical.id !== e.message.model) job.contextPercent = undefined;
    }
    if (e.type === 'message_update' && e.assistantMessageEvent.type === 'text_delta') delta += e.assistantMessageEvent.delta;
    if (e.type === 'turn_end') job.turns++;
    if (e.type === 'compaction_end' && !e.aborted && e.result) job.contextPercent = undefined;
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
  const restore = guardRequests(session, job);
  function partial() {
    const text = delta.trim() || progress;
    if (text) { job.result = text; job.partial = true; }
  }
  // Capture evidence even if the SDK doesn't settle before the cancellation deadline.
  const onAbort = () => { partial(); job.lineage.box?.close(); };
  signal.addEventListener('abort', onAbort, { once: true });
  try {
    hooks.ready();
    signal.throwIfAborted();
    const prefix = fresh && job.isolated && job.parentHistory ? inherited(job) : '';
    const limit = job.maxMinutes ? `Time limit: ${job.maxMinutes} min before a warning, then one minute to finish.\n\n` : '';
    await session.prompt(prefix + limit + task, { expandPromptTemplates: false });
    // An agent remains an address while its delegates settle. Mail, including
    // a question from a child, can resume the conversation before they finish.
    const box = job.lineage.box;
    while (box && !signal.aborted && !job.error) {
      const message = job.delivery?.propose();
      if (message) {
        await session.sendCustomMessage(message, { triggerTurn: true });
        continue;
      }
      if (!job.delegates.size) break;
      const changed = Promise.withResolvers<void>();
      box.changed = changed.resolve;
      try { await changed.promise; }
      finally { box.changed = undefined; }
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
    if (signal.aborted || job.error || job.limit) session.clearQueue();
    signal.removeEventListener('abort', onAbort);
    job.lineage.box?.close();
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
