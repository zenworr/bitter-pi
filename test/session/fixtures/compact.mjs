import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import {
  createAssistantMessageEventStream, fauxAssistantMessage, fauxToolCall, getCurrentTools, InMemoryCredentialStore,
} from '@earendil-works/pi-ai';
import { getBuiltinModel } from '@earendil-works/pi-ai/providers/all';
import {
  createAgentSessionFromServices, createAgentSessionRuntime, createAgentSessionServices,
  createCodemodeExtension, ModelRuntime, SessionManager, SettingsManager,
} from '@earendil-works/pi-coding-agent';
import checkpoints from '../../../extensions/checkpoints.ts';
import session from '../../../extensions/session.ts';

const model = { ...getBuiltinModel('openai-codex', 'gpt-6-luna'), contextWindow: 10000 };
export const compact = (args = {}) => fauxToolCall('compact', args);
export const batch = (...calls) => ({ content: calls });
// Keep the cut before this user message, not in the middle of the tool turn. Pi may
// legitimately issue *two* summary requests when splitting a turn.
export const task = 'Keep working. ' + 'Recent evidence. '.repeat(100);

function assistant(content, tokens = 100, cost = 0) {
  const message = fauxAssistantMessage(content, { stopReason: Array.isArray(content) ? 'toolUse' : 'stop' });
  const output = Math.min(tokens, 5);
  return {
    ...message, provider: model.provider, model: model.id, api: model.api,
    usage: {
      ...message.usage, input: tokens - output, output, totalTokens: tokens,
      cost: { ...message.usage.cost, input: cost, total: cost },
    },
  };
}

// Real SDK, resource loader, tools, disk-backed session, compaction and replacement.
// Only credentials and the streaming transport are synthetic, including the native
// Responses checkpoint exchange. Never let a model request fall through to a provider.
export async function compactFixture(t, options = {}) {
  const cwd = await mkdtemp(join(tmpdir(), 'bitter-session-compact-'));
  const errors = [], events = [], chats = [], summaries = [], native = [], handoffs = [], tools = [];
  const replies = [...(options.replies ?? [batch(compact())])];
  let runtime;
  t.after(async () => {
    runtime?.session.dispose();
    await rm(cwd, { recursive: true, force: true });
    assert.deepEqual(errors, []);
  });
  const manager = SessionManager.create(cwd, cwd);
  if (!options.short) {
    manager.appendMessage({ role: 'user', content: 'Archived task Z71', timestamp: Date.now() });
    manager.appendMessage(assistant('Previous answer. '.repeat(100)));
  }
  const settingsManager = SettingsManager.inMemory({
    cacheWarming: 'off', retry: { enabled: false },
    compaction: { enabled: true, reserveTokens: 1000, keepRecentTokens: options.short ? 20000 : 256 },
    ...(options.code ? { defaultTools: ['+codemode'], codemode: { mode: options.code } } : {}),
  });
  const modelRuntime = await ModelRuntime.create({
    credentials: new InMemoryCredentialStore(), modelsPath: null,
    modelsStorePath: join(cwd, 'catalog'), refreshOnCreate: false,
  });
  modelRuntime.hasConfiguredAuth = () => true;
  modelRuntime.checkAuth = async () => ({ type: 'api_key' });
  modelRuntime.getAuth = async () => ({ auth: { apiKey: 'fixture' } });

  async function respond(target, messages, opts) {
    // Pi can reach the transport with an already-aborted signal after a
    // pre-prompt compaction. No payload or billable request goes out then.
    if (opts.signal?.aborted) return { ...assistant('', 0), stopReason: 'aborted' };
    const input = structuredClone(messages.filter(m => m.role !== 'system'));
    for (const m of input) {
      if (m.role !== 'user') continue;
      if (typeof m.content === 'string') m.content = [{ type: 'text', text: m.content }];
      for (const block of m.content) if (block.type === 'text') block.type = 'input_text';
    }
    const payload = { model: target.id, input };
    const request = (await opts.onPayload?.(payload, target)) ?? payload;
    const prompt = request.input[0]?.content?.[0]?.text;
    const isNative = request.input.at(-1)?.type === 'compaction_trigger';
    if (!isNative && messages.length === 1 && request.input.some(item => item.type === 'compaction')) {
      handoffs.push(request.input);
      await opts.onResponse?.({ status: 529, headers: {} }, target);
      await options.onHandoff?.(opts.signal);
      if (opts.signal.aborted) return { ...assistant('', 0), stopReason: 'aborted' };
      return { ...assistant('', 17, 0.02), stopReason: 'error', errorMessage: '529 Overloaded' };
    }
    if (isNative || (request.input.length === 1 && prompt?.startsWith('<conversation>'))) {
      if (isNative) native.push(request.input);
      else summaries.push(prompt);
      await options.onSummary?.(opts.signal);
      if (opts.signal.aborted) return { ...assistant(''), stopReason: 'aborted' };
      // A returned native error can buy a text summary. Keep that independent
      // of whether Pi's subsequent summary succeeds or fails.
      if (isNative && options.nativeError)
        return { ...assistant('', 31, 0.25), stopReason: 'error', errorMessage: options.nativeError };
      const fail = typeof options.fail === 'function' ? options.fail() : options.fail;
      if (fail) {
        // Also cover the distinct successful response with no usable checkpoint.
        if (isNative) return assistant('No checkpoint.', 31, 0.25);
        return { ...assistant(''), stopReason: 'error', errorMessage: fail === true ? 'fixture summary error' : fail };
      }
      if (isNative) {
        const item = { type: 'compaction', id: `cmp_${native.length}`, encrypted_content: 'sealed-fixture' };
        await opts.onProviderStreamEvent({ type: 'response.completed', response: { status: 'completed', output: [item] } }, target);
      }
      return assistant(`Synthetic summary ${summaries.length}`, 100, 0.125);
    }
    tools.push(getCurrentTools(messages).map(t => t.name));
    chats.push(request.input);
    const next = replies.shift() ?? { content: 'Finished.' };
    if (next.onRequest) await next.onRequest();
    if (next.delayed) await setImmediate();
    const reply = assistant(next.content, next.tokens);
    // Pi ignores usage from messages timestamped at or before the latest cut.
    // A synthetic reply can arrive in the same millisecond as that cut.
    const cut = runtime.session.sessionManager.getBranch().findLast(e => e.type === 'compaction');
    if (cut) reply.timestamp = Math.max(reply.timestamp, Date.parse(cut.timestamp) + 1);
    return reply;
  }
  modelRuntime.streamSimple = (target, { messages }, opts) => {
    const stream = createAssistantMessageEventStream();
    respond(target, messages, opts).catch(error => {
      errors.push(error);
      return { ...assistant(''), stopReason: 'error', errorMessage: String(error) };
    }).then(reply => {
      stream.push({ type: 'start', partial: reply });
      stream.push(['error', 'aborted'].includes(reply.stopReason)
        ? { type: 'error', reason: reply.stopReason, error: reply }
        : { type: 'done', reason: reply.stopReason, message: reply });
      stream.end();
    });
    return stream;
  };

  runtime = await createAgentSessionRuntime(async target => {
    const services = await createAgentSessionServices({
      cwd, agentDir: cwd, settingsManager, modelRuntime,
      resourceLoaderOptions: {
        noExtensions: !options.code, noSkills: true, noThemes: true, noPromptTemplates: true, noContextFiles: true,
        systemPromptOverride: () => 'Synthetic test.',
        extensionFactories: [
          ...(options.code ? [createCodemodeExtension({ mode: options.code, models: false })] : []),
          pi => { pi.on('session_shutdown', event => { events.push(event); }); },
          ...(options.checkpoints ? [checkpoints] : []),
          ...(options.before ?? []),
          session,
          ...(options.after ?? []),
        ],
      },
    });
    assert.deepEqual(services.resourceLoader.getExtensions().errors, []);
    const result = await createAgentSessionFromServices({
      services, sessionManager: target.sessionManager, sessionStartEvent: target.sessionStartEvent,
      model, noTools: options.code ? undefined : 'builtin',
    });
    // Exercise unbound SDK hosts as well as print and delegated Agents, which bind waitForIdle.
    await result.session.bindExtensions({
      commandContextActions: options.bound ? { waitForIdle: () => result.session.waitForIdle() } : undefined,
      onError: error => errors.push(error.error),
    });
    result.session.subscribe(event => {
      if (['agent_start', 'agent_end', 'agent_settled', 'compaction_start', 'compaction_end'].includes(event.type))
        events.push(event);
    });
    return { ...result, services, diagnostics: services.diagnostics };
  }, { cwd, agentDir: cwd, sessionManager: manager });

  return {
    runtime, events, chats, summaries, native, handoffs, replies, tools, modelRuntime,
    get session() { return runtime.session; },
    get entries() { return runtime.session.sessionManager.getEntries(); },
    get messages() { return this.entries.filter(e => e.type === 'message').map(e => e.message); },
    get results() { return this.messages.filter(m => m.role === 'toolResult'); },
    get cuts() { return this.entries.filter(e => e.type === 'compaction'); },
    get continuations() { return this.entries.filter(e => e.type === 'custom_message'); },
    async run(input = task) {
      await runtime.session.prompt(input);
      assert(runtime.session.isIdle, 'prompt returned before the session settled');
    },
  };
}
