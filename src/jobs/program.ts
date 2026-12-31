import { setTimeout as delay } from 'node:timers/promises';
import { contentText, createAssistantMessageEventStream, fauxAssistantMessage, fauxToolCall, InMemoryCredentialStore,
  type ToolResultMessage, type Usage } from '@earendil-works/pi-ai';
import {
  type AgentSession, type CodemodeToolDetails, type ExtensionAPI, type ExtensionFactory, type ExtensionToolContext,
  ModelRuntime, ModelRegistry, type ToolDefinition,
  createAgentSession, createMcpExtension, createToolSearchExtension,
  DefaultResourceLoader, SessionManager, SettingsManager,
} from '@earendil-works/pi-coding-agent';
import { Type } from 'typebox';
import { createJobCodemode } from './codemode.ts';
import { add } from '../shared/usage.ts';
import { setMonitorName } from '../shared/monitor-client.ts';
import { childResources } from '../shared/settings.ts';
import { resolveBuiltins } from '../shared/execution.ts';
import type { JobInputs } from '../shared/inputs.ts';

export interface Options {
  inputs?: JobInputs;
  piSettings?: Pick<ReturnType<ExtensionAPI['getSettings']>, 'images' | 'codemode'>;
  ctx: Pick<ExtensionToolContext, 'cwd' | 'model' | 'modelRegistry'> & { trusted: boolean; tools: readonly string[] };
  code: string;
  rootEvents?: ExtensionAPI['events'];
  signal: AbortSignal;
  customTools: ToolDefinition[];
  models: boolean;
  pending?: readonly string[];
  excludeTools?: readonly string[];
  bind(pi: ExtensionAPI): void;
  start?(): void;
  finish?(): void;
  usage(value: Usage, provider?: string, model?: string): void;
  output(text: string, incomplete?: boolean): void;
}

function sleep(stop: AbortSignal): ToolDefinition {
  return {
    name: 'sleep', label: 'Sleep', exposure: 'codemode',
    description: 'Suspend this program without losing local state. Cancellation interrupts the wait.',
    parameters: Type.Object({ seconds: Type.Number({ exclusiveMinimum: 0, maximum: 2147483.647, description: 'Positive duration in seconds. Fractions allowed.' }) }),
    async execute(_id, { seconds }, signal) {
      const ms = Math.ceil(seconds * 1000);
      await delay(ms, undefined, { signal: signal ? AbortSignal.any([stop, signal]) : stop });
      return { content: [], details: {} };
    },
  };
}

const resources = ['list_mcp_resources', 'list_mcp_resource_templates', 'read_mcp_resource'];

// A host may also supply Code Mode for its model sessions. Jobs own the one
// scripted invocation (metering and teardown); duplicate registrations fail load.
function jobExtension(factory: ExtensionFactory): ExtensionFactory {
  return pi => factory({ ...pi, registerTool(tool) {
    if (tool.name !== 'codemode') pi.registerTool(tool);
  } });
}

// Snapshot the callable set before the first await. The creator may be gone by
// the time the child connects; never execute a tool through the old context.
function launch(opts: Options, registry: () => ModelRegistry) {
  const { inputs, ctx, models, customTools, bind, signal, pending = [], excludeTools = [], start, finish } = opts;
  const { cwd, model } = ctx;
  const { loader, cli, applyFlags } = childResources(opts, ctx.trusted);
  const { agentDir, settingsManager, disabledBuiltinExtensions } = loader;
  const settings = settingsManager.getSettings();
  const callable = new Set(ctx.tools);
  let tools = [...callable].filter(name => !name.includes('*') && !/^[+-]/.test(name) && name !== 'sleep');
  // Use Pi's resolved selection, not the defaultTools modifiers it supersedes.
  const deny = [...(cli.excludeTools ?? []), ...excludeTools];
  const serverTool = (name: string) => name.startsWith('mcp__');
  if (pending.length) {
    // Pi resolves ordered +/- entries under --no-tools. An allowlist without
    // mcp__ names keeps indirect MCP tools but not direct ones.
    if (cli.tools && (cli.noTools || !cli.tools.some(name => /^[+-]/.test(name)))) {
      const selected = SettingsManager.inMemory({ defaultTools: cli.tools }).getDefaultTools()!;
      tools = tools.filter(name => !serverTool(name));
      tools.push(...selected.filter(serverTool));
    } else tools.push(...pending.map(name => `${name}__*`));
  }
  const servers = pending.length || tools.some(serverTool);
  if (!servers) deny.push('mcp__*');
  if (!tools.some(serverTool)) deny.push(...resources.filter(name => !callable.has(name)));
  if (!servers && !resources.some(name => callable.has(name))) disabledBuiltinExtensions.push('mcp');

  // Give only the scripted Code Mode call access to the metered models. Other
  // tools and lifecycle hooks get the child registry, not the parent's providers.
  function codemode(pi: ExtensionAPI) {
    return createJobCodemode({ models })({ ...pi, registerTool(tool) {
      pi.registerTool({ ...tool, async execute(id, args, abort, _update, context) {
        signal.throwIfAborted();
        const script = models ? Object.create(context, { modelRegistry: { value: registry() } }) : context;
        start?.();
        try { return await tool.execute(id, args, abort, undefined, script); }
        finally { finish?.(); }
      } });
    } });
  }
  function gate(pi: ExtensionAPI) {
    signal.throwIfAborted();
    bind(pi);
    pi.on('tool_call', () => { signal.throwIfAborted(); });
  }
  const resourceLoader = new DefaultResourceLoader({
    ...loader,
    additionalExtensionPaths: inputs ? ['builtin:codemode'] : cli.extensions?.filter(path => path.startsWith('builtin:')),
    extensionFactories: [
      { name: 'codemode', builtin: true, factory: codemode },
      ...(inputs ? inputs.childExtensions.map(jobExtension) : [
        { name: 'tool-search', builtin: true, replaceable: true, factory: createToolSearchExtension() },
        { name: 'mcp', builtin: true, replaceable: true, factory: createMcpExtension() },
      ]),
      { name: 'job-scope', hidden: true, factory: gate },
    ],
  });
  // The terminal loader needs the original global and trusted-project resource paths.
  // The session gets a private copy, so child changes cannot persist.
  const local = SettingsManager.inMemory({ ...settings, cacheWarming: 'off',
    compaction: { ...settings.compaction, enabled: false }, retry: { ...settings.retry, enabled: false },
  }, { projectTrusted: settingsManager.isProjectTrusted() });
  const resolved = resolveBuiltins(inputs, cwd, tools, deny);
  return {
    applyFlags, cwd, agentDir, model, settingsManager: local, resourceLoader,
    sessionManager: SessionManager.inMemory(cwd), tools: [...tools, 'codemode', 'sleep'], excludeTools: resolved.excludeTools,
    customTools: [...resolved.customTools, ...customTools.filter(t => callable.has(t.name) && t.name !== 'codemode'), sleep(signal)],
  };
}

// Pi reports failed bus listeners like failed hooks. Nothing depends on listeners
// to these documented notifications, so they can't fail the job. Keep every other
// channel fatal: another extension may use one to set up a permission gate.
const observed = new Set([
  'system:prepared', 'store:listed', 'history:exported', 'archive:exported', 'session:continuation',
  'checkpoints:changed', 'browser:connection', 'computer:used',
].map(name => `events:bitter-pi:${name}`));

function report(result: ToolResultMessage, { output, signal }: Options, observerFailure?: string) {
  const text = contentText(result.content);
  const details = result.details as CodemodeToolDetails | undefined;
  // Pi writes spills and images to private temp files independent of the
  // session. Preserve its references. A failed spill has no fullOutputPath.
  const incomplete = !!details?.fullOutputPath || result.content.some((block, i) => block.type === 'text' && (
    (block.text.startsWith('Warning: truncated output') && block.text.includes('[Could not save the full output:')) ||
    (result.content[i + 1]?.type === 'image' && /\[Image \([^\n]+\) could not be saved:/.test(block.text))));
  output(text, incomplete);
  signal.throwIfAborted();
  if (observerFailure) throw Error(observerFailure);
  if (result.isError) throw Error(text.slice(-2048) || 'Code Mode failed without an error message.');
}

async function drive(session: AgentSession, { signal, code }: Options, ready: () => void) {
  const { agent, extensionRunner } = session;
  const call = fauxToolCall('codemode', { code });
  const id = call.id;
  let issued = false, called = false;
  let result: ToolResultMessage | undefined;
  let failure: string | undefined;
  let observerFailure: string | undefined;
  function unexpected(): never {
    failure ??= 'The JavaScript job stopped after an unexpected internal step.';
    throw Error(failure);
  }
  // Set these before binding. Even a session_start hook could otherwise run
  // slash commands/auth preflight, trigger a new turn or request a summary.
  session.prompt = async () => unexpected();
  session.compact = async () => unexpected();
  const send = session.sendCustomMessage.bind(session);
  session.sendCustomMessage = async (message, options) => {
    if (options?.triggerTurn) unexpected();
    await send(message, options);
  };
  agent.prepareRequest = undefined; // skip virtual model routing
  agent.streamFunction = () => {
    signal.throwIfAborted();
    if (issued || failure) unexpected();
    issued = true;
    const stream = createAssistantMessageEventStream();
    const message = fauxAssistantMessage(call, { stopReason: 'toolUse' });
    stream.push({ type: 'done', reason: 'toolUse', message });
    stream.end();
    return stream;
  };
  const before = agent.beforeToolCall;
  agent.beforeToolCall = async (event, abort) => {
    const { assistantMessage, toolCall, args } = event;
    if (!issued || called || failure || assistantMessage.stopReason !== 'toolUse' || assistantMessage.content.length !== 1 ||
        toolCall.name !== 'codemode' || toolCall.id !== id || toolCall.arguments.code !== code) unexpected();
    called = true;
    const decision = await before?.(event, abort);
    signal.throwIfAborted();
    if (failure || (args as { code: string }).code !== code) unexpected();
    return decision;
  };
  // End the loop at this boundary, without even a synthetic second request.
  agent.finishTurn = ({ toolResults }) => {
    const [message] = toolResults;
    if (!called || result || toolResults.length !== 1) unexpected();
    result = message;
    return { action: 'end' };
  };

  const deny = async (): Promise<never> => { throw Error('Background jobs cannot open Pi dialogs for approval or input.'); };
  const abort = () => { failure ??= 'An extension running in the JavaScript job stopped it.'; agent.abort(); };
  await session.bindExtensions({
    uiContext: { ...extensionRunner.getUIContext(), confirm: deny, select: deny, input: deny, editor: deny, custom: deny },
    abortHandler: abort, shutdownHandler: abort,
    onError: e => {
      if (observed.has(e.event)) return;
      // End observers cannot veto or filter a result. Still fail the job,
      // but only after logging the validated result, unlike failed gates.
      const message = `${e.event}: ${e.error}`;
      if (e.event === 'tool_execution_end' || e.event === 'turn_end' || e.event === 'agent_end' ||
          (called && e.event === 'message_start')) observerFailure ??= message;
      else failure ??= message;
    },
  });
  signal.throwIfAborted();
  if (failure) throw Error(failure);
  // In particular, Pi's MCP extension waits for direct servers here. Indirect
  // servers use Code Mode's pending namespaces instead. Never prompt with code.
  const prompt = 'Execute the assigned JavaScript job.';
  const selectedTools = session.getActiveToolNames();
  const { systemPromptOptions } = await extensionRunner.emitBeforeAgentStart(
    { messageType: 'user', prompt }, { cwd: session.sessionManager.getCwd(), selectedTools });
  signal.throwIfAborted();
  if (failure) throw Error(failure);
  const selected = new Set(systemPromptOptions.selectedTools);
  const removed = new Set(selectedTools.filter(name => !selected.has(name)));
  if (removed.size) session.setActiveToolsByName(session.getActiveToolNames().filter(name => !removed.has(name)));
  const driver = session.getAllTools().find(t => t.name === 'codemode');
  if (driver?.sourceInfo.path !== 'builtin:codemode' || !session.getActiveToolNames().includes('codemode'))
    throw Error('Code Mode is unavailable in this job.');
  ready();
  await agent.prompt(prompt);
  // Code Mode can finish an aborted turn with partial output. Validate it
  // as usual and let report log it before propagating cancellation.
  if (failure || !result) {
    signal.throwIfAborted();
    throw Error(failure || observerFailure || agent.state.errorMessage || 'The JavaScript job ended without a result.');
  }
  if (result.toolCallId !== id || result.toolName !== 'codemode') unexpected();
  return { result, observerFailure };
}

class CleanupError extends Error {
  name = 'CleanupError';
}

async function close(child: AgentSession, drained?: Promise<void>) {
  let timer: NodeJS.Timeout | undefined;
  let error: CleanupError | undefined;
  child.extensionRunner.onError(e => {
    if (e.event === 'session_shutdown') error ??= new CleanupError(`An extension failed while the job was shutting down: ${e.error}`);
  });
  try {
    const shutdown = child.extensionRunner.emit({ type: 'session_shutdown', reason: 'quit' });
    await Promise.race([Promise.all([shutdown, drained]), new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new CleanupError('The JavaScript job did not finish cleaning up within 2 seconds. Final usage is unconfirmed.')), 2000);
    })]);
    if (error) throw error;
  } finally { clearTimeout(timer); child.dispose(); }
}

export async function program(opts: Options): Promise<void> {
  const { signal, usage, ctx: { modelRegistry: source } } = opts;
  signal.throwIfAborted();
  let child: AgentSession | undefined;
  let timer: NodeJS.Timeout | undefined;
  const deadline = Promise.withResolvers<never>();
  function stop() {
    child?.agent.abort();
    timer = setTimeout(() => deadline.reject(new CleanupError('The JavaScript job did not stop within 1 second. Cleanup and final usage are unconfirmed.')), 1000);
  }
  // Pi aborts outstanding nested calls when the worker exits, but does not
  // await their cleanup. Track them independently of its bounded call record.
  let outstanding = 0;
  let drained: PromiseWithResolvers<void> | undefined;
  function ended() { if (--outstanding === 0) drained?.resolve(); }
  // Record one total per attribution, not an ever-growing series of parent
  // entries and branch walks while a program polls a metered tool.
  const charges = new Map<string, Parameters<Options['usage']>>();
  function charge(delta: Usage, provider?: string, model?: string) {
    const key = provider === undefined ? '' : JSON.stringify([provider, model]);
    const previous = charges.get(key);
    if (previous) add(previous[0], delta);
    else charges.set(key, [add(undefined, delta), provider, model]);
  }
  // Code Mode's aggregate omits model calls still in flight at worker exit.
  // Drain them like nested tools, even on cancellation or an unawaited call.
  function track<T extends { usage?: Usage }>(call: Promise<T>) {
    outstanding++;
    return call.then(result => {
      if (result.usage) charge(result.usage);
      return result;
    }).finally(ended);
  }
  let modelRuntime: ModelRuntime | undefined;
  const { applyFlags, ...config } = launch(opts, () => {
    // Use real receivers on both sides: the child owns the facade, while
    // catalog reads and metered requests use the creator's live registry.
    const registry = new ModelRegistry(modelRuntime!);
    registry.getModelsOfType = source.getModelsOfType.bind(source);
    registry.getAvailableOfType = source.getAvailableOfType.bind(source);
    registry.getModelOfType = source.getModelOfType.bind(source);
    registry.classify = (model, context, options) => {
      signal.throwIfAborted();
      options?.signal?.throwIfAborted();
      return track(source.classify(model, context, options));
    };
    registry.generateImages = (model, context, options) => {
      signal.throwIfAborted();
      options?.signal?.throwIfAborted();
      return track(source.generateImages(model, context, options));
    };
    return registry;
  });
  let starting = true;
  async function run() {
    signal.throwIfAborted();
    await config.resourceLoader.reload();
    signal.throwIfAborted();
    const [error] = config.resourceLoader.getExtensions().errors;
    if (error) throw Error(`Could not load extension ${error.path} for this job: ${error.error}`);
    modelRuntime = await ModelRuntime.create({ credentials: new InMemoryCredentialStore(),
      modelsPath: null, refreshOnCreate: false, signal });
    signal.throwIfAborted();
    const { session } = await createAgentSession({ ...config, modelRuntime });
    if (signal.aborted) { session.dispose(); signal.throwIfAborted(); }
    child = session;
    applyFlags(session.extensionRunner);
    // Pi resolves provider-authenticated MCP requests at call time.
    session.extensionRunner.getModelRegistry().getApiKeyForProvider = source.getApiKeyForProvider.bind(source);
    session.subscribe(event => {
      // Execution events precede Pi rolling nested usage into the outer
      // message. Count each call here, never the combined message as well.
      if (event.type === 'tool_execution_start' && event.parentToolCallId) outstanding++;
      if (event.type === 'tool_execution_end') {
        if (event.result.usage && (event.parentToolCallId || !opts.models)) charge(event.result.usage);
        if (event.parentToolCallId) ended();
      }
      if (event.type === 'entry_appended' && event.entry.type === 'usage') {
        const { usage: value, provider, model } = event.entry;
        charge(value, provider, model);
      }
    });
    setMonitorName(session.sessionManager, 'Job');
    return drive(session, opts, () => { starting = false; });
  }
  async function cleanup() {
    try { if (child) await close(child, drained?.promise); }
    finally { await modelRuntime?.dispose(); }
  }
  signal.addEventListener('abort', stop, { once: true });
  let primary: unknown;
  const work = run().finally(() => { starting = false; });
  try {
    const { result, observerFailure } = await Promise.race([work, deadline.promise]);
    report(result, opts, observerFailure);
  } catch (error) { primary = error; throw error; } finally {
    signal.removeEventListener('abort', stop);
    clearTimeout(timer);
    if (outstanding) drained = Promise.withResolvers<void>();
    try {
      // A pending session creation or startup hook still owns the runtime.
      // On deadline, let acquisition settle before the one cleanup; abort
      // checks prevent a late scripted turn.
      if (starting) void work.then(cleanup, cleanup).catch(console.error);
      else await cleanup();
    } catch (failure) {
      if (primary === undefined) throw failure;
      const detail = (e: unknown) => (e instanceof Error ? e.message : String(e)).slice(-180);
      throw new CleanupError(`${detail(primary)}; cleanup: ${detail(failure)}`, { cause: new AggregateError([primary, failure]) });
    } finally {
      for (const record of charges.values()) usage(...record);
      charges.clear();
    }
  }
  signal.throwIfAborted();
}
