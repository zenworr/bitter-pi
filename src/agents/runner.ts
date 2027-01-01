import { statSync } from 'node:fs';
import { mkdir, open as openFile, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { clampThinkingLevel, contentText, type Usage } from '@earendil-works/pi-ai';
import { calculateContextTokens, createAgentSession, SessionManager, type AgentSession, type AgentSessionEvent, type ModelRegistry, type ModelRuntime } from '@earendil-works/pi-coding-agent';
import { choose, UnlistedModel } from './profiles.ts';
import { errorText, waiting } from './records.ts';
import { matchesSavedLeaf, readSaved } from './history.ts';
import { inherited } from './prompt.ts';
import { scope } from './scope.ts';
import { ancestors } from '../shared/branch.ts';
import { setMonitorName } from '../shared/monitor-client.ts';
import type { ChildOptions, Job, Progress } from './types.ts';
import { notify } from '../shared/notify.ts';

export async function shutdown(session?: AgentSession) {
  if (!session) return;
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([session.extensionRunner.emit({ type: 'session_shutdown', reason: 'quit' }),
      new Promise(resolve => { timer = setTimeout(resolve, 3000).unref(); })]);
  } catch { /* an incomplete binding still needs disposal */ }
  finally { clearTimeout(timer); session.dispose(); }
}

async function sessions({ ctx, job, persist, resumeFile, cwd }: ChildOptions, runtime: ModelRuntime) {
  const parentSession = ctx.sessionManager.getSessionFile();
  // Without a saved parent, Pi would list a child as a standalone conversation.
  const location = parentSession && persist && join(dirname(parentSession), ctx.sessionManager.getSessionId());
  if (!resumeFile)
    return { manager: location ? SessionManager.create(cwd, location, { parentSession }) : SessionManager.inMemory(cwd) };
  // Never open the original for writing: other branches may still use it.
  const stat = statSync(resumeFile, { throwIfNoEntry: false });
  if (!stat?.isFile() || !stat.size) throw Error('Saved agent conversation is missing or empty. Start a new agent.');
  const saved = await readSaved({ file: resumeFile, parent: ctx.sessionManager }, job.controller.signal);
  const { manager: old } = saved;
  if (job.sessionLeaf && !matchesSavedLeaf(saved, job.sessionLeaf, job.interrupted ? parentSession : undefined))
    throw Error('Saved agent conversation changed and cannot be resumed from this point. Start a new agent.');
  if (!job.model) await checkSavedModel(ctx, job, old, runtime);
  // Keep the agent ID, not the Pi session ID: disposal of the old session
  // must not close providers or transcripts belonging to the copy.
  if (!location) return { manager: SessionManager.inMemory(old.getCwd(), undefined, old.getEntries()) };
  return { manager: SessionManager.create(old.getCwd(), location, { parentSession }), source: old };
}

async function checkSavedModel(ctx: ChildOptions['ctx'], job: Job, old: SessionManager, runtime: ModelRuntime) {
  // The parent checkpoint can predate a model switch. Pi restores the latest
  // response unless a virtual model routed it or a later change superseded it.
  let selected: { provider: string; id: string } | undefined;
  for (const e of ancestors(old)) {
    if (e.type === 'model_change') {
      if (!selected || ctx.modelRegistry.find(e.provider, e.modelId)?.api === 'pi-virtual')
        selected = { provider: e.provider, id: e.modelId };
      break;
    }
    if (!selected && e.type === 'message' && e.message.role === 'assistant' && e.message.api !== 'pi-virtual')
      selected = { provider: e.message.provider, id: e.message.model };
  }
  if (job.profile.model) {
    if (!selected) throw Error('Cannot tell which model the saved agent used. Start a new agent.');
    try { job.model = choose(ctx, job.profile, undefined, selected); }
    catch (error) {
      if (!(error instanceof UnlistedModel)) throw error;
      const checked = await recheck(error, job.controller.signal, runtime);
      job.model = choose(ctx, job.profile, undefined, selected, checked);
    }
  } else if (selected) {
    const model = ctx.modelRegistry.find(selected.provider, selected.id);
    if (!model || !ctx.modelRegistry.hasConfiguredAuth(model))
      throw Error(`Could not restore model ${selected.provider}/${selected.id}. Check in Pi that the model is available and its provider is signed in.`);
  }
}

function* rows(manager: SessionManager, source: SessionManager) {
  let chunk = JSON.stringify(manager.getHeader()) + '\n';
  for (const entry of source.getEntries()) {
    chunk += JSON.stringify(entry) + '\n';
    if (chunk.length >= 262144) { yield chunk; chunk = ''; }
  }
  if (chunk) yield chunk;
}

// SDK compatibility exception: ExtensionContext has no public runtime or
// stateful virtual router. Never fall back to another catalog or credentials.
function parentRuntime(registry: ModelRegistry) {
  const { runtime } = registry as unknown as { runtime?: ModelRuntime };
  // Extension loaders can use another SDK module instance than the host.
  if (!runtime || typeof runtime.getModel !== 'function' || typeof runtime.resolveModel !== 'function' ||
      typeof runtime.getPhysicalModel !== 'function' || typeof runtime.streamSimple !== 'function' ||
      typeof runtime.hasConfiguredAuth !== 'function' || typeof runtime.getAuth !== 'function')
    throw Error('Cannot start agents: this version of Pi has a missing or incompatible model runtime.');
  return runtime;
}

// Pi's availability snapshot can outlive a failed provider check. Ask only
// that provider, using the same chat-model filter as the snapshot.
export async function recheck(miss: UnlistedModel, signal?: AbortSignal, runtime = parentRuntime(miss.registry)) {
  const { provider, id, api } = miss.model;
  const available = await runtime.getAvailable(provider, { signal });
  signal?.throwIfAborted();
  const listed = available.find(m => m.provider === provider && m.id === id);
  if (!listed) throw miss;
  if (listed.api !== api) throw Error(`Model API mismatch: "${provider}/${id}".`);
  return listed;
}

function ready(job: Job, session: AgentSession, hooks: Hooks) {
  const expected = job.profile.model || job.invocation > 1 ? job.model : undefined;
  if (expected && (session.model?.provider !== expected.provider || session.model.id !== expected.id ||
    (Array.isArray(job.profile.model) && session.model.api === 'pi-virtual')))
    throw Error('Agent session did not use the model selected for this run.');
  // Model switches apply Pi's per-model defaults. Restore the worker's effort
  // (or the explicit override) afterwards, letting Pi clamp it for this model.
  const effort = job.invocation > 1 ? job.thinking : job.profile.thinking;
  if (effort) session.setThinkingLevel(effort);
  job.session = session;
  job.sessionFile = session.sessionFile;
  job.model = session.model;
  job.thinking = session.thinkingLevel;
  hooks.ready();
}

async function unavailable(): Promise<never> {
  throw Error('Session navigation and reload are unavailable in subagents.');
}

// Pi reports hook errors but continues binding the other extensions. A later
// session_start must not dispatch a turn or a summary before setup succeeds.
async function bindExtensions(session: AgentSession, ctx: ChildOptions['ctx'], signal: AbortSignal, sdk: boolean) {
  const { prompt, compact, sendCustomMessage } = session;
  let binding = sdk, failure: string | undefined;
  function stop() {
    if (binding) failure ??= 'An extension stopped the agent during startup.';
    else void session.abort();
  }
  async function premature(): Promise<never> {
    failure ??= 'An extension requested a turn or compaction before the agent finished starting.';
    throw Error(failure);
  }
  if (sdk) {
    session.prompt = session.compact = premature;
    session.sendCustomMessage = async (message, options) => {
      if (options?.triggerTurn && options.deliverAs !== 'nextTurn') return premature();
      await sendCustomMessage.call(session, message, options);
    };
  }
  await session.bindExtensions({
    abortHandler: sdk ? stop : undefined, shutdownHandler: sdk ? stop : undefined,
    onError(e) {
      if (binding && e.event !== 'session_shutdown') failure ??= `Could not bind extension ${e.extensionPath} (${e.event}) for this agent: ${e.error}`;
      else notify(ctx, e.error);
    },
    // Commands must be able to wait through later settlement listeners and their deferred turns.
    commandContextActions: {
      waitForIdle: session.waitForIdle.bind(session),
      newSession: unavailable, fork: unavailable, navigateTree: unavailable, switchSession: unavailable, reload: unavailable,
    },
  });
  if (failure) throw Error(failure);
  signal.throwIfAborted();
  binding = false;
  if (sdk) Object.assign(session, { prompt, compact, sendCustomMessage });
}

async function open(o: ChildOptions, hooks: RunHooks) {
  const { ctx, job, cwd, resumeFile, inputs } = o;
  const { signal } = job.controller;
  const { bind, narrow, ...loader } = await scope(o);
  signal.throwIfAborted();
  const modelRuntime = inputs?.modelRuntime ?? parentRuntime(ctx.modelRegistry);
  const override = job.model;
  const { manager, source } = await sessions(o, modelRuntime);
  signal.throwIfAborted();
  let copy: string | undefined, session: AgentSession | undefined;
  try {
    if (source) {
      const file = manager.getSessionFile()!;
      await mkdir(dirname(file), { recursive: true });
      const handle = await openFile(file, 'wx', 0o600);
      copy = file;
      try { await handle.writeFile(rows(manager, source), { signal }); }
      finally { await handle.close(); }
      signal.throwIfAborted();
      manager.setSessionFile(file);
    }
    const appended = additions(manager);
    // A validated saved model can be available even when Pi's cached auth
    // would send automatic restoration to a different provider.
    const created = await createAgentSession({ ...loader, modelRuntime,
      cwd, sessionManager: manager, model: job.model, thinkingLevel: job.thinking });
    session = created.session;
    hooks.meter = meter(job, session, hooks.usage, appended);
    if (signal.aborted || created.modelFallbackMessage)
      throw Error(created.modelFallbackMessage || 'Agent stopped before startup.');
    // SDK overrides don't update an existing transcript. Record the selection
    // on the copy before binding, including any effort clamped by the new model.
    if (resumeFile && override) manager.appendModelChange(override.provider, override.id);
    if (resumeFile && (override || job.thinking)) manager.appendThinkingLevelChange(session.thinkingLevel);
    bind(session);
    if (!resumeFile) manager.appendSessionInfo(`subagent-${job.type}#${job.id.slice(0, 8)}`);
    await bindExtensions(session, ctx, signal, !!inputs);
    narrow(session);
    ready(job, session, hooks);
    return session;
  } catch (error) {
    job.session = undefined;
    job.sessionFile = resumeFile;
    // A failed cleanup must not replace the cause of the refused startup.
    const warn = (failure: unknown) => notify(ctx, `Cleanup after failed agent startup: ${errorText(failure)}`);
    await shutdown(session).catch(warn);
    if (copy) await rm(copy, { force: true }).catch(warn);
    throw error;
  }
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
  reply?(stop: AbortSignal, run?: AbortSignal): Promise<void> | void;
  ready(): void;
  usage(value: Usage, provider: string, model: string): void;
}

// Abort during a slow preflight must not start a provider request after the hook returns.
function guardRequests(session: AgentSession, job: Job, reply: Hooks['reply']) {
  const { signal: stop } = job.controller;
  const agent = session.agent, original = agent.transformContext, prepare = agent.prepareRequest;
  const next = agent.prepareNextTurnWithContext;
  let resume: typeof next;
  if (next && reply) agent.prepareNextTurnWithContext = resume = (turn, signal) => {
    // Let Pi start the turn and commit pending steering before reporting an abort.
    if (stop.aborted || signal?.aborted) return;
    const wait = turn.toolResults.length && reply(stop, signal);
    if (!wait) return next.call(agent, turn, signal);
    return wait.then(() => {
      if (stop.aborted || signal?.aborted) return;
      return next.call(agent, turn, signal);
    });
  };
  const expected = job.profile.model ? job.model : undefined;
  const pin = job.profile.thinking;
  const matches = (m: Job['model']) => !expected || (m?.provider === expected.provider && m.id === expected.id && m.api === expected.api);
  // Check the selection before virtual routing and the effective physical model after it.
  const checked: NonNullable<typeof prepare> = async (request, signal) => {
    stop.throwIfAborted();
    if (resume) signal?.throwIfAborted();
    if (!matches(session.model)) throw Error('Agent model changed from the one selected for this run.');
    const effort = pin && clampThinkingLevel(session.model ?? request.model, pin);
    if (effort && session.thinkingLevel !== effort) throw Error('Agent thinking level changed from the one set in its profile.');
    const virtual = session.model?.api === 'pi-virtual';
    const update = await prepare?.(request, signal);
    const model = update?.model ?? request.model;
    if (expected?.api !== 'pi-virtual' && !matches(model))
      throw Error('Agent request routed to a different model.');
    const level = update?.thinkingLevel ?? request.thinkingLevel;
    // A virtual model's own levels can clamp the pin, even to off. Its router may still honor the original.
    if (effort && level !== clampThinkingLevel(model, effort) && !(virtual && level === clampThinkingLevel(model, pin)))
      throw Error('Agent request routed to a different thinking level.');
    return update || undefined;
  };
  if (expected || pin || resume) agent.prepareRequest = checked;
  const guard: NonNullable<typeof original> = async (messages, signal) => {
    stop.throwIfAborted();
    // A provider can stay silent between dispatch and the first response
    // event. Committed input is already delivered, even if stopped then.
    job.delivery?.confirm(session);
    const result = original ? await original(messages, signal) : messages;
    stop.throwIfAborted();
    return result;
  };
  agent.transformContext = guard;
  return async () => {
    if (resume && agent.prepareNextTurnWithContext === resume) agent.prepareNextTurnWithContext = next;
    if (agent.transformContext === guard) agent.transformContext = original;
    if (agent.prepareRequest === checked) agent.prepareRequest = prepare;
    if (expected && !matches(session.model)) {
      await session.setModel(expected);
      if (!pin && job.thinking) session.setThinkingLevel(job.thinking);
    }
    if (pin) session.setThinkingLevel(pin);
  };
}

// A wrapper such as Code Mode is active again once its last nested call returns.
// Report one active leaf, preferring work over waits when both run in parallel.
function track(job: Job) {
  type Call = { name: string; started: number; children: number };
  let calls: Map<string, Call> | undefined, tools: Set<Call>, waits: Set<Call>;
  const leaves = (call: Call) => call.name === 'wait' ? waits : tools;
  function phase(activity: Progress['activity'], call?: Call) {
    const now = Date.now();
    const old = job.progress;
    if (!call && old?.activity === activity && !old.toolName) old.lastProgressAt = now;
    else job.progress = { activity, activityStartedAt: call?.started ?? now, lastProgressAt: now, toolName: call?.name };
  }
  function trackEvent(e: AgentSessionEvent) {
    switch (e.type) {
      case 'turn_start': return phase('inference');
      case 'compaction_start': case 'summarization_retry_attempt_start': return phase('compacting');
      case 'auto_retry_start': case 'summarization_retry_scheduled': return phase('retrying');
      case 'compaction_end': case 'agent_end': case 'agent_settled': return phase('settling');
      case 'tool_execution_start': case 'tool_execution_end': {
        if (!calls) { calls = new Map(); tools = new Set(); waits = new Set(); }
        const parent = e.parentToolCallId !== undefined ? calls.get(e.parentToolCallId) : undefined;
        if (e.type === 'tool_execution_start') {
          if (parent && ++parent.children === 1) leaves(parent).delete(parent);
          const call = { name: e.toolName, started: Date.now(), children: 0 };
          calls.set(e.toolCallId, call);
          leaves(call).add(call);
        } else {
          const call = calls.get(e.toolCallId);
          if (!call) return;
          calls.delete(e.toolCallId);
          leaves(call).delete(call);
          if (parent && --parent.children === 0) leaves(parent).add(parent);
        }
        const tool = tools.values().next().value, wait = waits.values().next().value;
        return phase(tool ? 'tool' : wait ? 'waiting' : 'settling', tool ?? wait);
      }
      case 'turn_end':
        // A script can return without awaiting every nested call.
        if (calls?.size) { calls.clear(); tools.clear(); waits.clear(); }
        return phase('settling');
      case 'message_start': case 'message_update': case 'message_end': case 'tool_execution_update':
        // All stream updates count, including reasoning and incremental tool arguments.
        if (job.progress) job.progress.lastProgressAt = Date.now();
    }
  }
  return { trackEvent, phase };
}

type RunHooks = Hooks & { meter(): void };

function meter(job: Job, session: AgentSession, charge: Hooks['usage'], appended = additions(session.sessionManager)) {
  return () => {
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
      if (entry.type === 'usage') charge(usage, entry.provider, entry.model);
      else if (message?.role === 'assistant') charge(usage, message.provider, message.responseModel ?? message.model);
      else {
        // Tool results and summaries carry no model identity in Pi's session format.
        const model = session.model ?? job.model!;
        charge(usage, model.provider, model.id);
      }
    }
  };
}

async function drive(o: ChildOptions, task: string, hooks: RunHooks) {
  const { job } = o, { signal } = job.controller;
  signal.throwIfAborted();
  const fresh = !job.session;
  const session = job.session ?? await open(o, hooks);
  // A resume can rename an agent while its extensions stay loaded.
  setMonitorName(session.sessionManager, job.handle ?? job.type);
  if (!fresh) {
    if (job.model && job.model !== session.model) await session.setModel(job.model);
    signal.throwIfAborted();
    ready(job, session, hooks);
  }
  signal.throwIfAborted();
  const box = job.lineage.box;
  let delta = '', progress = '';
  let answer: string | undefined;
  let selected = session.model, physical = selected;
  // Only steer at a successful turn boundary. Pi would otherwise continue
  // after a provider failure instead of leaving unread input for warm resume.
  let unconfirmed: (() => void) | undefined;
  const missing = 'Could not confirm delivery of /agents input. It is still queued for resume.';
  function correct(idle = false) {
    const next = box?.corrections?.[0];
    if (!next || unconfirmed || signal.aborted) return;
    const input = { role: 'user' as const, content: next.text, timestamp: next.timestamp };
    // Agent listeners run in order. AgentSession has now applied extension
    // replacements and committed the message; session.subscribe runs too soon.
    unconfirmed = session.agent.subscribe(e => {
      if (e.type !== 'message_end' || e.message.role !== 'user' || (!idle && e.message !== input)) return;
      const leaf = session.sessionManager.getLeafEntry();
      if (leaf?.type !== 'message' || leaf.message !== e.message || contentText(e.message.content) !== next.text)
        throw Error(missing);
      box?.corrections?.shift();
      unconfirmed?.();
      unconfirmed = undefined;
    });
    if (idle) return session.prompt(next.text, { expandPromptTemplates: false });
    session.agent.steer(input);
  }
  const { trackEvent, phase } = track(job);
  const off = session.subscribe(e => {
    if (job.abandoned) return;
    trackEvent(e);
    if (e.type === 'agent_start' || (e.type === 'turn_end' && !job.error)) correct();
    if (e.type === 'tool_execution_end') box?.directWaits?.delete(e.toolCallId);
    if (e.type !== 'message_update') {
      hooks.meter();
      if (selected !== session.model) {
        selected = session.model;
        job.contextPercent = undefined;
      }
    }
    if (e.type === 'tool_execution_start') {
      if (box && e.toolName === 'wait') {
        if (e.parentToolCallId === undefined) (box.directWaits ??= new Set()).add(e.toolCallId);
        else box.directWaits?.delete(e.toolCallId);
      }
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
    job.error = m.stopReason === 'error' ? m.errorMessage || 'The model provider returned an error without details.'
      : m.stopReason === 'length' ? 'The answer was cut off at the output token limit.'
      : m.stopReason === 'aborted' ? m.errorMessage || 'Request was aborted'
      : m.stopReason === 'toolUse' && !calls ? 'The run ended before the tool returned a result.' : undefined;
    delta = '';
  });
  const restore = guardRequests(session, job, hooks.reply);
  function partial() {
    const text = delta.trim() || progress;
    if (text) { job.result = text; job.partial = true; }
  }
  // Capture evidence even if the SDK doesn't settle before the cancellation deadline.
  const onAbort = () => { partial(); job.lineage.box?.close(); };
  signal.addEventListener('abort', onAbort, { once: true });
  try {
    signal.throwIfAborted();
    const prefix = fresh && job.isolated && job.parentHistory ? inherited(job) : '';
    await session.prompt(prefix + task, { expandPromptTemplates: false });
    // An agent remains an address while its delegates settle. Mail, including
    // a question from a child, can resume the conversation before they finish.
    while (box && !signal.aborted && !job.error) {
      if (unconfirmed) throw Error(missing);
      if (box.corrections?.length) {
        await correct(true);
        continue;
      }
      const message = job.delivery?.propose();
      if (message) {
        await session.sendCustomMessage(message, { triggerTurn: true });
        continue;
      }
      if (!waiting(job)) break;
      phase('waiting');
      const changed = Promise.withResolvers<void>();
      box.changed = changed.resolve;
      try { await changed.promise; }
      finally { box.changed = undefined; }
    }
    if (job.progress?.activity === 'waiting') phase('settling');
    if (!signal.aborted && !job.error) {
      if (answer) job.result = answer;
      else job.error = 'Agent ended without a final answer.';
    }
  } finally {
    off();
    unconfirmed?.();
    if (!job.abandoned && !job.result) partial();
    if (signal.aborted || job.error || unconfirmed) session.clearQueue();
    signal.removeEventListener('abort', onAbort);
    // Stop taking input as soon as the last successful turn ends. On error
    // the manager keeps the inbox for a later invocation of this agent.
    if (job.result && !job.partial && !job.error) box?.close();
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
  // Setup can fail after extensions record usage. Open installs the cursor
  // before binding, after any historical entries have been copied.
  const active = { ...hooks, meter: j.session ? meter(j, j.session, hooks.usage) : () => {} };
  let finished = false;
  const work = drive(o, task, active).finally(() => { finished = true; active.meter(); });
  try {
    await Promise.race([work, deadline.promise]);
    if (!finished) {
      j.abandoned = work.catch(() => {});
      // Report what is already committed; work drains the same cursor on settlement.
      active.meter();
    }
  } finally {
    signal.removeEventListener('abort', stop);
    clearTimeout(timer);
    await o.resetHistory();
  }
}
