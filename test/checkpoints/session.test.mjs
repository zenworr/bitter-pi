import assert from 'node:assert/strict';
import { channel } from 'node:diagnostics_channel';
import { once } from 'node:events';
import { existsSync, readFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { createAssistantMessageEventStream, getCurrentTools, toToolDeclaration } from '@earendil-works/pi-ai';
import { getBuiltinModel } from '@earendil-works/pi-ai/providers/all';
import {
  createAgentSession,
  createCodemodeExtension,
  DefaultResourceLoader,
  getLatestCompactionEntry,
  ModelRuntime,
  SessionManager,
  SettingsManager,
} from '@earendil-works/pi-coding-agent';
import checkpoints from '../../extensions/checkpoints.ts';
import { deferred, route } from '../../src/checkpoints/native.ts';

const codex = { ...getBuiltinModel('openai-codex', 'gpt-6-luna'), contextWindow: 10000 };
const claude = {
  ...codex,
  provider: 'claude-code',
  api: 'claude-code-stream-json',
  id: 'claude-haiku-5-5',
  baseUrl: 'process://claude-code',
};
const anthropic = {
  ...codex,
  provider: 'anthropic',
  api: 'anthropic-messages',
  id: 'claude-haiku-5-5',
  baseUrl: 'https://api.anthropic.com',
};
const text = (text) => [{ type: 'text', text }];
const user = (content) => ({ role: 'user', content, timestamp: Date.now() });
function assistant(model, content, totalTokens = 100) {
  return {
    role: 'assistant',
    provider: model.provider,
    model: model.id,
    api: model.api,
    timestamp: Date.now(),
    stopReason: 'stop',
    content: text(content),
    usage: {
      input: totalTokens - 5,
      output: 5,
      cacheWrite: 0,
      cacheRead: 0,
      totalTokens,
      cost: { input: 0, output: 0, cacheWrite: 0, cacheRead: 0, total: 0 },
    },
  };
}
const item = { type: 'compaction', id: 'cmp_a', encrypted_content: 'encrypted-test' };
const block = { type: 'compaction', content: 'portable handoff', signature: 'signed-test' };
const billing = 'Claude Code billing: this request was charged to Claude usage credits instead of your plan limits ' +
  '(rate limit status unknown). Pi stopped so further requests are not charged.';
const lookup = {
  name: 'project_lookup',
  description: 'Find a project by slug',
  parameters: { type: 'object', properties: { slug: { type: 'string' } }, required: ['slug'] },
};

// Claude Code's payload omits its tools, so record what each request declared.
const declared = new WeakMap();
const toolsOf = request => request.tools ?? request.input?.[0].tools ?? declared.get(request);

// Real Pi dispatch, projection, disk, /compact and extension loader. Script only the model transport.
async function fixture(t, model, options = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'native-test-'));
  const errors = [],
    sent = [],
    handoffs = [],
    native = [],
    events = [];
  const sm = SessionManager.create(dir, dir);
  options.seed?.(sm);
  const old = sm.appendMessage(user('Old evidence A820'));
  sm.appendMessage(assistant(model, 'Earlier work.'));
  if (options.image) sm.appendMessage(user([{ type: 'image', mimeType: 'image/png', data: 'secret-image' }]));
  sm.appendMessage(user('Next task'));
  sm.appendMessage(assistant(model, 'Retained answer. '.repeat(24)));
  if (options.wireKey) sm.resetLeaf(); // Start without synthetic history, as in a fresh session.
  const settingsManager = SettingsManager.inMemory({
    compaction: {
      enabled: options.enabled ?? true,
      reserveTokens: 200,
      keepRecentTokens: options.keepRecentTokens ?? 40,
      modelOverrides: { [`${model.provider}/${model.id}`]: { reserveTokens: 1000 } },
    },
    images: { blockImages: Boolean(options.image) },
    cacheWarming: 'off',
    ...(options.codeOnly ? { defaultTools: ['+codemode'], codemode: { mode: 'only' } } : {}),
    retry: { enabled: true, baseDelayMs: 1, maxRetries: 1, provider: options.providerRetry },
    httpIdleTimeoutMs: options.idleTimeout,
  });
  const runtime = await ModelRuntime.create({
    authPath: join(dir, 'auth'),
    modelsPath: null,
    modelsStorePath: join(dir, 'catalog'),
    refreshOnCreate: false,
  });
  runtime.hasConfiguredAuth = () => true;
  runtime.checkAuth = async () => ({ type: 'api_key' });
  runtime.getAuth = async () => ({ auth: { apiKey: 'fixture' } });
  runtime.getRegisteredNativeProvider = () => ({ supportsSignedCompaction: options.patched ?? true });
  runtime.streamSimple = (m, { messages }, opts) => {
    const stream = createAssistantMessageEventStream();
    queueMicrotask(async () => {
      if (opts.signal?.aborted) {
        stream.push({ type: 'error', reason: 'aborted', error: { ...assistant(m, ''), stopReason: 'aborted' } });
        stream.end();
        return;
      }
      options.inspect?.(messages, opts);
      const tools = getCurrentTools(messages).map((t) => t.name);
      const chat = messages
        .filter((x) => x.role !== 'system')
        .map((x) => ({
          role: x.role,
          content: typeof x.content === 'string' ? text(x.content) : structuredClone(x.content),
        }));
      const payload =
        m.provider === 'claude-code'
          ? { api: m.api, frames: chat.map((message) => ({ message })) }
          : m.provider === 'anthropic'
            ? { model: m.id, messages: chat, betas: ['base'], tools }
            : {
              model: m.id,
              input: [
                { type: 'additional_tools', tools },
                { role: 'developer', content: 'sys' },
                ...(options.extraInput ?? []),
                ...chat.map((x) => ({ ...x, content: x.content.map((c) => ({ ...c, type: 'input_text' })) })),
              ],
            };
      const request = options.wireKey
        ? await anthropicRequest(m, messages, opts, options.wireKey)
        : (await opts.onPayload?.(payload, m)) ?? payload;
      if (m.provider === 'claude-code') declared.set(request, tools);
      let reply;
      if (request.compaction || request.input?.at(-1).type === 'compaction_trigger') {
        if (request.compaction) {
          // Claude Code's prepareFrames skips system updates and blank user blocks.
          const last = chat.findLast(x => x.role !== 'user' || x.content.some(c => c.type !== 'text' || c.text.trim()));
          assert(last?.role === 'user' || last?.role === 'toolResult', 'Claude needs a final user or tool result');
        }
        native.push({ request, signal: opts.signal, disableContinuation: opts.disableContinuation });
        options.started?.resolve();
        await options.gate;
        reply = { ...assistant(m, ''), responseModel: options.responseModel };
        const error = options.cutError ?? (native.length === 2 && options.rejectSecondCut);
        if (error) {
          if (options.status) await opts.onResponse?.({ status: options.status, headers: {} }, m);
          reply = { ...failure(m, error), ...options.cutFailure };
        } else if (m.provider === 'anthropic') {
          const content_block = { ...block, ...options.block, signature: options.invalid ? '' : block.signature };
          await opts.onProviderStreamEvent({ type: 'content_block_start', index: 0, content_block }, m);
          await opts.onProviderStreamEvent(
            {
              type: 'message_delta',
              delta: { stop_reason: 'compaction' },
              usage: { input_tokens: 0, output_tokens: 0, iterations: [{ input_tokens: 95, output_tokens: 5 }] },
            },
            m,
          );
          Object.assign(reply, {
            content: [], responseModel: options.responseModel,
            usage: { ...reply.usage, input: 0, output: 0, totalTokens: 0 },
            stopReason: 'error',
            rawStopReason: 'compaction',
            errorMessage: 'Unhandled stop reason: compaction',
          });
        } else if (request.compaction) {
          reply.rawStopReason = 'compaction';
          reply.diagnostics = [
            {
              type: 'claude-code.compaction',
              details: { block: { ...block, signature: options.invalid ? '' : block.signature } },
            },
          ];
        } else
          await opts.onProviderStreamEvent({
            type: 'response.completed',
            response: { status: options.invalid ? 'incomplete' : 'completed', output: [{ ...item }] },
          });
      } else if (request.input?.some((x) => x.type === 'compaction') && messages.length === 1) {
        handoffs.push({ request, model: m, signal: opts.signal });
        reply = (await options.handoff?.(m, opts)) ?? assistant(m, 'portable handoff');
      } else {
        sent.push(request);
        reply = options.answer?.(m, request, sent.length) ?? assistant(m, 'new response');
      }
      stream.push({ type: 'start', partial: reply });
      stream.push(
        reply.stopReason === 'error' || reply.stopReason === 'aborted'
          ? { type: 'error', reason: reply.stopReason, error: reply }
          : { type: 'done', reason: reply.stopReason, message: reply },
      );
      stream.end();
    });
    return stream;
  };
  const open = async (target, manager) => {
    const resourceLoader = new DefaultResourceLoader({
      cwd: dir,
      agentDir: dir,
      settingsManager,
      noSkills: true,
      noThemes: true,
      noPromptTemplates: true,
      noContextFiles: true,
      systemPromptOverride: options.system ? undefined : () => 'Synthetic test.',
      additionalExtensionPaths: ['checkpoints', ...(options.computer ? ['computer'] : []), options.agentHistory ? 'agents' : 'history', ...(options.compactTurn ? ['session'] : [])]
        .slice(options.beforeCheckpoints ? 1 : 0).map(name => join(import.meta.dirname, '../../extensions/', name + '.ts')),
      extensionFactories: [
        ...(options.beforeCheckpoints ? [options.beforeCheckpoints, checkpoints] : []),
        ...(options.system ? [options.system] : []),
        ...(options.codeOnly ? [createCodemodeExtension({ models: false })] : []),
        (pi) => {
          pi.events.on('bitter-pi:checkpoints:changed', data => events.push(data));
          if (options.context) pi.on('context', options.context);
          if (options.turnStart) pi.on('turn_start', options.turnStart);
          if (options.beforeStart) pi.on('before_agent_start', options.beforeStart);
          if (options.messageEnd) pi.on('message_end', options.messageEnd);
          if (options.lookup) pi.registerTool({ ...lookup, label: 'Lookup', execute: async () => assert.fail() });
        },
      ],
    });
    await resourceLoader.reload();
    assert.deepEqual(resourceLoader.getExtensions().errors, []);
    const { session } = await createAgentSession({
      model: target,
      modelRuntime: runtime,
      cwd: dir,
      agentDir: dir,
      sessionManager: manager,
      settingsManager,
      noTools: options.wireKey ? undefined : 'builtin',
      resourceLoader,
    });
    await session.bindExtensions({
      mode: 'rpc',
      uiContext: options.ui,
      onError: (e) => errors.push(e.error),
    });
    const active = options.lookup ? ['history', lookup.name] : ['history'];
    if (options.computer) active.push('computer');
    if (options.compactTurn) active.push('compact', 'session');
    if (options.agentHistory) session.setActiveToolsByName(['history']);
    if (!options.wireKey) assert.deepEqual(session.getActiveToolNames().sort(), active.sort());
    return session;
  };
  let session = await open(model, sm);
  t.after(async () => {
    session.dispose();
    await rm(dir, { recursive: true, force: true });
    assert.deepEqual(errors, []);
  });
  return {
    sm,
    old,
    handoffs,
    native,
    sent,
    session,
    runtime,
    errors,
    events,
    duplicate: target => open(target, SessionManager.open(sm.getSessionFile(), dir)),
    async reopen(target) {
      session.dispose();
      session = await open(target, SessionManager.open(sm.getSessionFile(), dir));
      return session;
    },
  };
}

for (const model of [codex, claude, anthropic]) {
  test(`${model.provider}: replay only current tool definitions after reload and during compaction`, async (t) => {
    const requests = [];
    const oldTools = ['history_lookup_v1', 'calendar_sync', lookup.name].map((name) => ({
      name, description: 'Old interface', parameters: { type: 'object', properties: { offset: { type: 'number' } } },
    }));
    const f = await fixture(t, model, {
      lookup: true,
      seed(sm) {
        sm.appendMessage({
          role: 'system', content: '', timestamp: Date.now(), toolsAdded: structuredClone(oldTools),
        });
        sm.appendMessage(user('Earlier task'));
        sm.appendCompaction('Old summary', null, 50000);
      },
      inspect(messages) {
        // The final tool set alone hides obsolete additions followed by removals.
        requests.push(structuredClone(messages.filter((m) => m.role === 'system')));
      },
    });
    await f.session.reload();
    await f.session.prompt('Continue.');
    await f.session.compact();
    assert.equal(f.native.length, 1);
    const session = await f.reopen(model);
    await session.prompt('Continue again.');
    assert.equal(requests.length, 3);
    const live = new Map(session.getAllTools().map((tool) => [tool.name, toToolDeclaration(tool)]));
    for (const systems of requests) {
      for (const { toolsAdded = [], toolsRemoved = [] } of systems) {
        for (const tool of toolsAdded) assert.deepEqual(tool, live.get(tool.name));
        for (const tool of toolsRemoved) assert(live.has(tool.name), tool.name);
      }
      assert.deepEqual(getCurrentTools(systems).find((tool) => tool.name === lookup.name), lookup);
    }
    for (const request of f.sent) {
      assert.deepEqual(toolsOf(request).toSorted(), ['history', lookup.name]);
    }
    assert.deepEqual(f.sm.getBranch()[0].message.toolsAdded, oldTools);
    assert.deepEqual(f.sm.getBranch().find((e) => e.type === 'compaction').systemMessage.toolsAdded, oldTools);
  });
}

for (const model of [codex, claude, anthropic]) {
  test(
    `${model.provider}: on-demand cut, intact tail, reopen, portable switch`,
    { timeout: 15000 },
    async (t) => {
      const f = await fixture(t, model, { answer: (m, _, n) => assistant(m, 'Reply.', n === 1 ? 8400 : 100) });
      await f.session.prompt('Below threshold.');
      await f.session.prompt('Keep this later instruction.');
      assert.equal(f.native.length, 0);
      assert.equal(getLatestCompactionEntry(f.sm.getBranch()), null);
      const result = await f.session.compact();
      assert.equal(result.summary, model === codex ? deferred : block.content);
      assert.equal(f.native.length, 1);
      const charges = f.sm.getBranch().filter((e) => e.type === 'usage' && e.kind === 'native-compaction');
      assert.equal(
        charges.reduce((n, e) => n + e.usage.totalTokens, 0),
        100,
      );
      if (model === anthropic) assert(charges.every((e) => e.usage.cost.total > 0));
      assert.equal(result.usage, undefined);
      assert.match(JSON.stringify(f.sm.buildSessionContext().messages), /Keep this later instruction/);
      assert.doesNotMatch(JSON.stringify(f.sm.buildSessionContext().messages), /Old evidence/);
      const session = await f.reopen(model);
      await session.prompt('Continue.');
      const wire = f.sent.at(-1);
      assert.match(JSON.stringify(wire), /The history tool includes messages and tool results from before compaction/);
      assert.doesNotMatch(JSON.stringify(session.messages), /The history tool includes messages and tool results from before compaction/);
      if (model === codex) {
        assert.deepEqual(wire.input[0].tools, ['history']);
        assert.deepEqual(
          wire.input.find((x) => x.type === 'compaction'),
          item,
        );
      } else {
        assert.deepEqual(toolsOf(wire), ['history']);
        assert.deepEqual((wire.frames?.[0].message ?? wire.messages[0]).content[0], block);
        if (model === anthropic) assert.deepEqual(wire.betas, ['base', 'compact-2026-09-04']);
      }
      const other = await f.reopen(model === codex ? claude : codex);
      assert.equal(f.handoffs.length, 0);
      await other.prompt('Switch.');
      assert.equal(JSON.stringify(f.sent.at(-1)).match(/The history tool includes messages and tool results from before compaction/g)?.length, 1);
      if (model === codex) {
        assert.equal(f.handoffs[0].model.id, codex.id);
        assert.doesNotMatch(
          JSON.stringify(f.handoffs[0].request),
          /Switch\.|Keep this later instruction|Retained answer/,
        );
        const cached = await f.reopen(claude);
        await cached.prompt('Continue on the new model.');
        assert.equal(
          cached.sessionManager.getBranch().filter((e) => e.kind === 'native-compaction').length,
          2,
        );
      }
      assert.equal(f.handoffs.length, model === codex ? 1 : 0);
      assert.match(JSON.stringify(f.sent.at(-1)), /portable handoff/);
      assert.doesNotMatch(JSON.stringify(f.sent.at(-1)), /signed-test|encrypted-test/);
    },
  );
  test(`${model.provider}: Pi threshold makes a single on-demand cut`, async (t) => {
    const f = await fixture(t, model, { answer: (m, _, n) => assistant(m, 'Reply.', n === 1 ? 8400 : 9100) });
    await f.session.prompt('Below threshold.');
    assert.equal(f.native.length, 0);
    await f.session.prompt('Cross limit.');
    const entry = getLatestCompactionEntry(f.sm.getBranch());
    assert.equal(entry?.summary, model === codex ? deferred : block.content);
    assert.equal(f.handoffs.length, 0);
    assert.equal(f.native.length, 1);
    assert.match(JSON.stringify(f.sm.buildSessionContext().messages), /Cross limit/);
  });
  test(`${model.provider}: repeated summary text on a sibling branch never restores its checkpoint`, async (t) => {
    const f = await fixture(t, model);
    const first = await f.session.compact();
    const prior = getLatestCompactionEntry(f.sm.getBranch());
    // Give the old entry a distinct opaque marker. Both providers return the same summary on branch B.
    if (model === codex)
      prior.details.window.users = [{ role: 'user', content: [{ type: 'input_text', text: 'A-private' }] }];
    else prior.details.window.block = { ...block, signature: 'A-private' };
    f.sm.branch(f.old);
    f.sm.appendMessage(user('B-only instruction'));
    f.sm.appendMessage(assistant(model, 'B response. '.repeat(24)));
    f.session.refreshContext();
    await f.session.extensionRunner.emit({ type: 'session_tree' });
    const second = await f.session.compact();
    assert.equal(first.summary, second.summary);
    await f.session.prompt('Branch B');
    const wire = JSON.stringify(f.sent.at(-1));
    assert.doesNotMatch(wire, /A-private/);
    assert.match(wire, model === codex ? /encrypted-test/ : /signed-test/);

    // An SDK switch (or an earlier tree listener) can send before our tree notification.
    f.sm.branch(prior.id);
    f.session.refreshContext();
    await f.session.prompt('Back on A');
    assert.match(JSON.stringify(f.sent.at(-1)), /A-private/);
  });
  test(`${model.provider}: overflow retry can cut past an oversized final input`, async (t) => {
    const f = await fixture(t, model, {
      answer(m, request) {
        if (JSON.stringify(request).length <= 40000) return assistant(m, 'recovered');
        return {
          ...assistant(m, ''),
          content: [],
          stopReason: 'error',
          errorMessage:
            'Your input exceeds the context window of this model. Please adjust your input and try again.',
        };
      },
    });
    f.sm.appendMessage(assistant(model, 'x'.repeat(8500)));
    f.session.refreshContext();
    await f.session.prompt('HUGE' + 'Zy4Q'.repeat(8300));
    assert.equal(f.native.length, 0);
    assert.doesNotMatch(JSON.stringify(f.sent.at(-1)), /HUGE/);
    assert.equal(f.session.messages.at(-1).stopReason, 'stop');
  });
  test(`${model.provider}: Pi image blocking applies to native requests`, async (t) => {
    const f = await fixture(t, model, { image: true });
    await f.session.compact();
    const wire = JSON.stringify(f.native[0].request);
    assert.doesNotMatch(wire, /secret-image/);
    assert.match(wire, /Image reading is disabled/);
    if (model === codex) {
      const { users } = getLatestCompactionEntry(f.sm.getBranch()).details.window;
      assert.deepEqual(users.map(u => u.content[0].text), ['Next task']);
    }
  });
  test(`${model.provider}: large tool result is summarized, not left over threshold`, async (t) => {
    const f = await fixture(t, model);
    const call = assistant(model, '');
    call.stopReason = 'toolUse';
    call.content = [{ type: 'toolCall', id: 'large', name: 'lookup', arguments: {} }];
    f.sm.appendMessage(call);
    f.sm.appendMessage({
      role: 'toolResult',
      toolName: 'lookup',
      toolCallId: 'large',
      content: text('heavy'.repeat(7300)),
      timestamp: Date.now(),
      isError: false,
    });
    f.sm.appendMessage(assistant(model, 'short'));
    await f.session.compact();
    assert.match(JSON.stringify(f.native[0].request), /heavy/);
    assert.doesNotMatch(JSON.stringify(f.sm.buildSessionContext().messages), /heavy/);
  });
  test(`${model.provider}: invalid native result falls back to Pi`, async (t) => {
    const f = await fixture(t, model, { invalid: true });
    const result = await f.session.compact();
    assert.equal(f.native.length, 1);
    assert.equal(result.details?.native, undefined);
    assert.match(result.summary, /new response/);
  });
}

for (const source of [codex, getBuiltinModel('openai', 'gpt-5.4')]) {
  test(`${source.provider}: repeated cuts stay native until another model needs text`, async (t) => {
    const f = await fixture(t, source, { enabled: false });
    await f.session.compact();
    f.sm.appendMessage(user('Earlier note'));
    f.sm.appendMessage(assistant(source, 'Another answer. '.repeat(24)));
    await f.session.compact();
    assert.equal(f.handoffs.length, 0);
    assert.match(JSON.stringify(f.native[1].request), /encrypted-test/);
    const next = await f.reopen({ ...source, id: 'different-model' });
    await next.prompt('Switch model.');
    await next.prompt('Stay here.');
    assert.equal(f.handoffs.length, 1);
    assert.equal(f.handoffs[0].model.provider, source.provider);
    for (const payload of f.sent) {
      assert.match(JSON.stringify(payload), /portable handoff/);
      assert.doesNotMatch(JSON.stringify(payload), /encrypted-test|native checkpoint/);
    }
    const original = await f.reopen(source);
    await original.prompt('Switch back.');
    assert.match(JSON.stringify(f.sent.at(-1)), /encrypted-test/);
    assert.equal(f.handoffs.length, 1);
  });
}

for (const provider of ['openai', 'openai-codex']) {
  test(`${provider}: a short intact tail does not evict earlier prompts on the second cut`, async (t) => {
    const model = getBuiltinModel(provider, 'gpt-6.3-astra');
    const f = await fixture(t, model, { enabled: false, keepRecentTokens: 60 });
    const prompts = [
      'The secret codeword is PELICAN-42. Reply only: noted.',
      'Use the bash tool to run `echo recipe`, then write three short sentences about recipe data models.',
      'What is the secret codeword? Answer with the codeword only.',
      'Write five short sentences about ingredient tables.',
    ];
    f.sm.resetLeaf();
    for (const [i, reply] of ['noted.', 'Recipe. '.repeat(40), 'PELICAN-42', 'Table. '.repeat(40)].entries()) {
      f.sm.appendMessage(user(prompts[i]));
      f.sm.appendMessage(assistant(model, reply));
      if (i === 1 || i === 3) await f.session.compact();
    }
    const sequence = (request) =>
      request.input
        .filter((x) => x.role === 'user' || x.type === 'compaction')
        .map((x) => (x.type === 'compaction' ? x : x.content[0].text));
    const reminder = 'The history tool includes messages and tool results from before compaction.';
    assert.deepEqual(sequence(f.native[1].request), [prompts[0], prompts[1], item, reminder, prompts[2], prompts[3]]);
    const next = await f.reopen(model);
    await next.prompt(prompts[2]);
    const replay = sequence(f.sent[0]);
    assert.deepEqual(replay, [...prompts, item, reminder, prompts[2]]);
    await next.prompt('Continue.');
    const first = f.sent[0].input;
    assert.deepEqual(f.sent[1].input.slice(0, first.length), first);
    assert.equal(JSON.stringify(f.sent[1]).match(/The history tool includes messages and tool results from before compaction/g)?.length, 1);
    assert.equal(f.handoffs.length, 0);
  });
}

for (const model of [codex, anthropic]) {
  test(`${model.provider}: outgoing checkpoint edits stay local to one request`, async t => {
    const window = model === codex ? {
      users: [{ role: 'user', content: [{ type: 'input_text', text: 'Original prompt' }] }],
      item: { ...item, metadata: { tags: ['original'] } },
    } : {
      block: { ...block, tool_changes: [{ type: 'tool_addition', tool: { name: 'history' } }] },
    };
    const f = await fixture(t, model, {
      enabled: false,
      seed(sm) {
        sm.appendMessage(user('Earlier task'));
        sm.appendCompaction(model === codex ? deferred : block.content, null, 50000, {
          native: route(model), window: structuredClone(window),
        });
      },
    });
    const saved = sm => getLatestCompactionEntry(sm.getBranch()).details.window;
    const outgoing = request => {
      if (model !== codex) return { block: request.messages[0].content[0] };
      const i = request.input.findIndex(x => x.type === 'compaction');
      return { users: [request.input[i - 1]], item: request.input[i] };
    };
    const edit = request => {
      const copy = outgoing(request);
      assert.equal(JSON.stringify(copy), JSON.stringify(window));
      if (model === codex) {
        copy.users[0].content[0].text = 'Redacted';
        copy.item.encrypted_content = 'Changed';
        copy.item.metadata.tags.push('extra');
      } else {
        copy.block.cache_control = { type: 'ephemeral' };
        copy.block.tool_changes[0].tool.name = 'other';
      }
    };
    await f.session.prompt('First');
    edit(f.sent[0]);
    assert.deepEqual(saved(f.sm), window);
    await f.session.prompt('Second');
    assert.deepEqual(outgoing(f.sent[1]), window);
    if (model === codex) {
      const other = await f.reopen(claude);
      await other.prompt('Switch');
      edit(f.handoffs[0].request);
      assert.deepEqual(saved(other.sessionManager), window);
    }
    const next = await f.reopen(model);
    const original = saved(next.sessionManager);
    assert.deepEqual(original, window);
    const cut = await next.compact();
    edit(f.native[0].request);
    assert.deepEqual(original, window);
    if (model === codex) assert.deepEqual(cut.details.window.users[0], window.users[0]);
  });
}

test('Codex retains only Pi user prompts across cuts, not summaries, notices or mail', async t => {
  const f = await fixture(t, codex, {
    enabled: false,
    extraInput: [{ type: 'reasoning', encrypted_content: 'retained' }],
  });
  f.sm.appendCompaction('Old text summary', f.old, 100);
  f.sm.appendCustomMessageEntry('subagent-notification', 'Agent completed', true);
  f.sm.appendCustomMessageEntry('bitter-pi:mail', 'Incoming mail', true);
  f.sm.appendMessage(user([...text('First part'), ...text('Second part')]));
  f.sm.appendMessage(assistant(codex, 'Retained answer. '.repeat(24)));
  const first = await f.session.compact();
  assert.match(JSON.stringify(f.native[0].request), /Old text summary.*Agent completed.*Incoming mail/);
  const prompts = ['Old evidence A820', 'Next task', 'First part', 'Second part'];
  const texts = cut => cut.details.window.users.flatMap(u => u.content.map(p => p.text));
  assert.deepEqual(texts(first), prompts);
  f.sm.appendMessage(user('Follow-up'));
  f.sm.appendMessage(assistant(codex, 'More work. '.repeat(24)));
  const second = await f.session.compact();
  assert.deepEqual(texts(second), [...prompts, 'Follow-up']);
  assert.doesNotMatch(JSON.stringify(f.native[1].request), /Old text summary|Agent completed|Incoming mail/);
});

for (const enabled of [true, false]) {
  test(`Codex: only the injected reminder is excluded from prompt replay (history ${enabled})`, async t => {
    const reminder = 'The history tool includes messages and tool results from before compaction.';
    const f = await fixture(t, codex, { enabled: false, keepRecentTokens: 140 });
    if (!enabled) f.session.setActiveToolsByName([]);
    f.sm.resetLeaf();
    // Keep distinct neighbors so dropping a real prompt and saving the note cannot cancel out.
    const prompts = [];
    for (let i = 0; i < 3; i++) {
      for (const text of ['begin ' + i, reminder, 'end ' + i]) {
        f.sm.appendMessage(user(text));
        prompts.push(text);
      }
      f.sm.appendMessage(assistant(codex, 'Retained answer. '.repeat(60)));
      const { details } = await f.session.compact();
      const users = f.native.at(-1).request.input.filter(x => x.role === 'user');
      assert.equal(users.length, prompts.length + Number(enabled && i > 0));
      assert.deepEqual(details.window.users.map(u => u.content[0].text), prompts);
    }
  });
}

test('a transcript tool requiring an agent ID does not imply access to pre-compaction branch history', async t => {
  const f = await fixture(t, codex, { enabled: false, agentHistory: true });
  assert.deepEqual(f.session.getToolDefinition('history').parameters.required, ['id']);
  for (let i = 0; i < 2; i++) {
    f.sm.appendMessage(user(`task ${i}`));
    f.sm.appendMessage(assistant(codex, 'Retained answer. '.repeat(60)));
    await f.session.compact();
  }
  assert.equal(f.native.length, 2);
  assert.doesNotMatch(JSON.stringify(f.native[1].request), /The history tool includes/);
});

test('prompt replay stops at an image, keeping only newer text', async t => {
  const f = await fixture(t, codex, { enabled: false });
  await f.session.compact();
  f.sm.appendMessage(user([...text('Picture'), { type: 'image', mimeType: 'image/png', data: 'image-data' }]));
  f.sm.appendMessage(user('After image'));
  f.sm.appendMessage(assistant(codex, 'Retained answer. '.repeat(24)));
  const { details } = await f.session.compact();
  assert.deepEqual(details.window.users, [{ role: 'user', content: [{ type: 'input_text', text: 'After image' }] }]);
});

test('blocked images stop prompt replay without excluding genuine replacement text', async t => {
  const f = await fixture(t, codex, { enabled: false, image: true });
  await f.session.compact();
  const image = { type: 'image', mimeType: 'image/png', data: 'image-data' };
  const literal = 'Image reading is disabled.';
  f.sm.appendMessage(user([image]));
  f.sm.appendMessage(user([...text('Picture'), image]));
  f.sm.appendMessage(user(literal));
  f.sm.appendMessage(assistant(codex, 'Retained answer. '.repeat(24)));
  const { details } = await f.session.compact();
  const wire = JSON.stringify(f.native[1].request);
  assert.doesNotMatch(wire, /image-data/);
  assert.equal(wire.split(literal).length - 1, 3);
  assert.deepEqual(details.window.users, [{ role: 'user', content: [{ type: 'input_text', text: literal }] }]);
  await f.session.prompt('Continue');
  const { input } = f.sent[0];
  const prefix = input.slice(0, input.findIndex(x => x.type === 'compaction'));
  assert.deepEqual(prefix.filter(x => x.role === 'user'), details.window.users);
});

test('prompt replay respects zero, short tails, small windows and the default budget', async (t) => {
  // Fill the replay budget exactly. No older prompt should fit.
  for (const [keep, contextWindow, budget] of [
    [0, 500_000, 0],
    [60, 500_000, 120],
    [600, 10_000, 1000],
    [20_000, 500_000, 20_000],
  ]) {
    const model = { ...codex, contextWindow };
    const f = await fixture(t, model, { enabled: false, keepRecentTokens: keep });
    f.sm.appendMessage(user('old'));
    f.sm.appendMessage(user('x'.repeat(Math.max(1, budget * 4))));
    f.sm.appendMessage(assistant(model, 'y'.repeat(keep * 4 + 1)));
    const { details } = await f.session.compact();
    const lengths = details.window.users.map((u) => u.content[0].text.length);
    assert.deepEqual(lengths, budget ? [budget * 4] : []);
  }
});

for (const model of [claude, anthropic]) {
  const reference = (name) => ({ type: 'tool_reference', name });
  const addition = (name) => ({ type: 'tool_addition', tool: reference(name) });
  const removal = (name) => ({ type: 'tool_removal', tool: reference(name) });
  const inline = { type: 'tool_addition', tool: { type: 'tool_definition', definition: lookup } };
  const mcp = (server_name) => ({
    type: 'tool_addition', tool: { type: 'mcp_tool_reference', server_name, name: lookup.name },
  });
  for (const [label, tool_changes, signed] of [
    ['null changes', null, true],
    ['empty changes', [], true],
    ['active tools', [addition('history'), addition(lookup.name)], true],
    ['active Pi alias', [addition('mcp__pi__project_lookup'), mcp('pi')], true],
    ['same name on another server', [mcp('other')], false],
    ['removed extension', [removal('calendar_sync')], false],
    ['renamed Pi tool', [addition('mcp__pi__history_lookup_v1')], false],
    ['mixed live and obsolete', [addition(lookup.name), addition('old_index')], false],
    ['removal of an active tool', [removal(lookup.name)], false],
    ['inline definition of an active tool', [inline], false],
  ]) {
    test(`${model.provider}: saved signed block with ${label} after reload`, async (t) => {
      const saved = {
        ...block,
        content: 'Summary of earlier work: calendar_sync retired.',
        encrypted_content: 'opaque-test',
        tool_changes,
      };
      const f = await fixture(t, model, {
        enabled: false,
        lookup: true,
        seed(sm) {
          sm.appendMessage(user('Earlier task'));
          sm.appendCompaction(saved.content, null, 50000, {
            native: route(model), window: { block: structuredClone(saved) },
          });
        },
      });
      const session = await f.reopen(model);
      await session.reload();
      await session.prompt('Continue.');
      assert.deepEqual(toolsOf(f.sent[0]).toSorted(), ['history', lookup.name]);
      assert.match(JSON.stringify(f.sent[0]), /Retained answer/);
      assert.deepEqual(getLatestCompactionEntry(session.sessionManager.getBranch()).details.window.block, saved);
      await session.compact();
      assert.equal(f.native.length, 1);
      for (const request of [f.sent[0], f.native[0].request]) {
        const first = (request.frames?.[0].message ?? request.messages[0]).content[0];
        // Pi can't show a chat request's final declarations to extensions.
        const verified = model !== claude || request.compaction || !tool_changes?.length;
        if (signed && verified) assert.deepEqual(first, saved);
        else {
          assert.equal(first.type, 'text');
          assert(first.text.includes(saved.content));
          assert.doesNotMatch(JSON.stringify(request), /opaque-test|tool_changes|signed-test/);
        }
      }
      await session.prompt('Use the fresh checkpoint.');
      assert.deepEqual((f.sent[1].frames?.[0].message ?? f.sent[1].messages[0]).content[0], block);
    });
  }
}

// Exercise the real serializer, including OAuth name mapping and strict schemas.
// Stop in onPayload: neither credentials nor a network connection are needed.
async function anthropicRequest(model, messages, opts, apiKey) {
  const { streamSimple } = await import('@earendil-works/pi-ai/api/anthropic-messages');
  let request;
  const result = await streamSimple(model, { messages }, {
    apiKey,
    sessionId: opts.sessionId,
    reasoning: opts.reasoning,
    disableContinuation: opts.disableContinuation,
    fetch: async () => assert.fail('Unexpected provider request'),
    async onPayload(payload) {
      request = (await opts.onPayload?.(payload, model)) ?? payload;
      throw new Error('Captured before transport');
    },
  }).result();
  assert(request, result.errorMessage);
  return request;
}

for (const [auth, wireKey, history] of [['OAuth', 'sk-ant-oat-offline', true], ['API key', 'offline', false]]) {
  test(`anthropic ${auth}: compaction reuses the serialized session prefix, including after a checkpoint`, async (t) => {
    const model = { ...getBuiltinModel('anthropic', 'claude-opus-5-5'), contextWindow: 10000 };
    const f = await fixture(t, model, {
      wireKey,
      enabled: true,
      answer: m => assistant(m, 'Reply. '.repeat(60)),
    });
    if (!history) f.session.setActiveToolsByName(f.session.getActiveToolNames().filter(n => n !== 'history'));
    for (let i = 0; i < 2; i++) {
      await f.session.prompt('Start.');
      await f.session.prompt('More.');
      await f.session.prompt('Continue.');
      assert.equal(f.native.length, i);
      await f.session.compact();
      assert.equal(f.native.length, i + 1);
      const warm = f.sent.at(-1);
      const cut = f.native.at(-1).request;
      assert(warm.tools.some(t => t.strict && t.name.toLowerCase() === 'read'));
      assert(warm.system.some(b => b.text.includes('Synthetic test.')));
      if (i) {
        assert.deepEqual(warm.messages[0].content[0], block);
        assert.equal(JSON.stringify(warm.messages).includes('The history tool includes messages'), history);
      }
      assert.deepEqual(cut.compaction, { type: 'summarize' });
      assert.deepEqual(cut.betas, [...new Set([...warm.betas, 'compact-2026-09-04'])]);
      // Compare serialized values, not just tool names or unordered object keys.
      for (const key of ['tools', 'system', 'messages', 'thinking', 'output_config'])
        assert.equal(JSON.stringify(cut[key]), JSON.stringify(warm[key]), key);
    }
  });
}

test('anthropic: tool changes in the retained tail update only the declarations in the compacted prefix', async (t) => {
  const model = getBuiltinModel('anthropic', 'claude-opus-5-5');
  const f = await fixture(t, model, {
    wireKey: 'sk-ant-oat-offline',
    enabled: false,
    keepRecentTokens: 2000,
    answer: (m, _, n) => assistant(m, 'Reply. '.repeat(n === 2 ? 1500 : 60)),
  });
  const all = f.session.getActiveToolNames();
  f.session.setActiveToolsByName(all.filter(n => n !== 'edit'));
  await f.session.prompt('Start.');
  await f.session.prompt('More.');
  f.session.setActiveToolsByName(all.filter(n => n !== 'write'));
  await f.session.prompt('Private tail marker.');
  await f.session.compact();
  const warm = f.sent.at(-1), cut = f.native[0].request;
  assert(warm.tools.some(t => t.name === 'Edit'));
  assert(!warm.tools.some(t => t.name === 'Write'));
  assert.deepEqual(cut.tools, warm.tools);
  assert.doesNotMatch(JSON.stringify(cut.messages), /Private tail marker/);
});

test('Claude Code: a provider that no longer supports signed checkpoints receives text', async t => {
  const options = {};
  const f = await fixture(t, claude, options);
  await f.session.compact();
  options.patched = false;
  await f.session.prompt('Continue.');
  assert.match(JSON.stringify(f.sent[0]), /portable handoff/);
  assert.doesNotMatch(JSON.stringify(f.sent[0]), /signed-test/);
});

test('anthropic: automatic compaction uses the forced prompt for this run only', async t => {
  const model = { ...getBuiltinModel('anthropic', 'claude-opus-5-5'), contextWindow: 10000 };
  const f = await fixture(t, model, {
    wireKey: 'offline',
    beforeStart: () => ({ systemPrompt: 'Forced test prompt.' }),
    answer: m => assistant(m, 'Reply. '.repeat(60), 9100),
  });
  await f.session.prompt('Start.');
  assert.match(JSON.stringify(f.sent[0].system), /Forced test prompt/);
  assert.deepEqual(f.native[0].request.system, f.sent[0].system);
  f.sm.appendMessage(user('Later task.'));
  f.sm.appendMessage(assistant(model, 'Later reply. '.repeat(60)));
  await f.session.compact();
  assert.match(JSON.stringify(f.native[1].request.system), /Synthetic test/);
  assert.doesNotMatch(JSON.stringify(f.native[1].request.system), /Forced test prompt/);
});

for (const reset of ['none', 'tree', 'reload']) {
  test(`anthropic: Code Mode only keeps hidden declarations out of native compaction (${reset})`, async (t) => {
    const model = getBuiltinModel('anthropic', 'claude-opus-5-5');
    const f = await fixture(t, model, {
      wireKey: 'offline',
      enabled: false,
      codeOnly: true,
      answer: m => assistant(m, 'Reply. '.repeat(60)),
    });
    await f.session.prompt('Start.');
    if (reset === 'reload') await f.session.reload();
    if (reset === 'tree') {
      const leaf = f.sm.getLeafId();
      await f.session.prompt('Other.');
      await f.session.navigateTree(leaf);
    }
    await f.session.compact();
    const warm = f.sent[0], cut = f.native[0].request;
    assert(warm.tools.some(t => t.name === 'codemode'));
    assert(!warm.tools.some(t => t.name === 'read'));
    assert.deepEqual(cut.tools, warm.tools);
    const saved = getLatestCompactionEntry(f.sm.getBranch()).details.window.block;
    saved.tool_changes = [{ type: 'tool_addition', tool: { type: 'tool_reference', name: 'read' } }];
    await f.session.prompt('Continue.');
    assert(f.session.getActiveToolNames().includes('read'));
    assert.match(JSON.stringify(f.sent.at(-1)), /portable handoff/);
    assert.doesNotMatch(JSON.stringify(f.sent.at(-1)), /signed-test/);
  });
}

for (const [name, signed] of [['codemode', true], ['history', false]]) {
  test(`claude-code: native compaction ${signed ? 'keeps' : 'rejects'} a signed reference to ${signed ? 'visible' : 'hidden'} ${name}`, async t => {
    const saved = { ...block, tool_changes: [{ type: 'tool_addition', tool: { type: 'tool_reference', name: `mcp__pi__${name}` } }] };
    const f = await fixture(t, claude, {
      enabled: false,
      codeOnly: true,
      seed(sm) {
        sm.appendMessage(user('Earlier task'));
        sm.appendCompaction(saved.content, null, 50000, { native: route(claude), window: { block: structuredClone(saved) } });
      },
    });
    f.session.setActiveToolsByName(['history', 'codemode']);
    await f.session.prompt('Continue.');
    await f.session.compact();
    assert(f.session.getActiveToolNames().includes(name));
    const chat = f.sent[0], { request: cut } = f.native[0];
    for (const request of [chat, cut]) assert.deepEqual(declared.get(request), ['codemode']);
    assert.deepEqual(Object.keys(chat), ['api', 'frames']);
    assert.deepEqual(Object.keys(cut), ['api', 'frames', 'compaction']);
    // Without visible declarations, chat always sends the readable text.
    assert.equal(chat.frames[0].message.content[0].type, 'text');
    assert.match(chat.frames[0].message.content[0].text, /portable handoff/);
    const [first] = cut.frames[0].message.content;
    if (signed) assert.deepEqual(first, saved);
    else {
      assert.equal(first.type, 'text');
      assert.match(first.text, /portable handoff/);
      assert.doesNotMatch(JSON.stringify(cut), /signed-test|tool_changes/);
    }
  });
}

test('anthropic: a repeated cut summarizes the signed block outside message threads', async (t) => {
  const f = await fixture(t, anthropic, { enabled: false });
  await f.session.compact();
  f.sm.appendMessage(user('Earlier note'));
  f.sm.appendMessage(assistant(anthropic, 'Another answer. '.repeat(24)));
  const second = await f.session.compact();
  assert.deepEqual(second.details.window.block, block);
  assert.equal(f.native.length, 2);
  assert.deepEqual(f.native[1].request.messages[0].content[0], block);
  for (const n of f.native) assert.deepEqual(n.request.betas, ['base', 'compact-2026-09-04']);
  assert(f.native.every((n) => n.disableContinuation));
});

test('switch then compact without a chat turn uses the handoff in the new checkpoint', async (t) => {
  const f = await fixture(t, codex);
  await f.session.compact();
  f.sm.appendMessage(user('Earlier note'));
  f.sm.appendMessage(assistant(codex, 'Another answer. '.repeat(24)));
  const next = await f.reopen(claude);
  await next.compact();
  assert.equal(f.handoffs.length, 1);
  assert.match(JSON.stringify(f.native[1].request), /portable handoff/);
  assert.doesNotMatch(JSON.stringify(f.native[1].request), /encrypted-test|native checkpoint/);
});

test('instruction and failed native fallback give Pi the previous text, not a placeholder', async (t) => {
  for (const instructions of ['only files', undefined]) {
    const options = {};
    const f = await fixture(t, codex, options);
    await f.session.compact();
    f.sm.appendMessage(user('Earlier note'));
    f.sm.appendMessage(assistant(codex, 'Another answer. '.repeat(24)));
    options.invalid = true;
    await f.session.compact(instructions);
    assert.equal(f.handoffs.length, 1);
    assert.match(JSON.stringify(f.sent), /portable handoff/);
    assert.doesNotMatch(JSON.stringify(f.sent), /encrypted-test|native checkpoint/);
  }
});

const summarizing = 'Asking the original model for a summary…';

for (const outcome of ['incomplete', 'cancelled']) {
  test(`pre-prompt handoff: ${outcome} does not cause a second attempt`, async (t) => {
    const working = [], notices = [];
    let cancelNext = false;
    const f = await fixture(t, codex, {
      beforeStart(_, ctx) { if (cancelNext) ctx.abort(); },
      ui: { setWorkingMessage: message => working.push(message), notify: message => notices.push(message) },
      async handoff(m) {
        if (outcome === 'cancelled') next.abortCompaction();
        else return { ...assistant(m, 'partial'), stopReason: 'length' };
      },
    });
    await f.session.compact();
    f.sm.appendMessage(user('Earlier note'));
    f.sm.appendMessage({ ...assistant(codex, 'More work. '.repeat(24), 8400), timestamp: Date.now() + 1 });
    const next = await f.reopen({ ...claude, contextWindow: 8500 });
    const starts = [];
    next.subscribe((e) => {
      if (e.type === 'compaction_start') starts.push(e.reason);
    });
    await next.prompt('Switch.');
    assert.deepEqual(starts, ['threshold']);
    assert.equal(f.handoffs.length, 1);
    assert.equal(f.sent.length, 0);
    assert.deepEqual(working, [summarizing, undefined]);
    assert.equal(notices.length, outcome === 'cancelled' ? 0 : 1);
    const reply = next.messages.at(-1);
    assert.equal(reply.stopReason, 'aborted');
    if (outcome === 'cancelled') assert.doesNotMatch(reply.errorMessage ?? '', /text summary/);
    else {
      assert.match(reply.errorMessage, /didn’t return a complete text summary/);
      assert.equal(reply.errorMessage, notices[0]);
      next.setAutoCompactionEnabled(false);
      cancelNext = true;
      await next.prompt('Unrelated cancellation.');
      const cancelled = next.messages.at(-1);
      assert.equal(cancelled.stopReason, 'aborted');
      assert.doesNotMatch(cancelled.errorMessage ?? '', /text summary/);
      assert.equal(f.handoffs.length, 1);
    }
  });
}

test('a selection during a pre-prompt handoff keeps the original summary request and updates the next chat', async t => {
  const f = await fixture(t, codex, { handoff: () => next.setModel(anthropic) });
  await f.session.compact();
  f.sm.appendMessage(user('Earlier note'));
  f.sm.appendMessage({ ...assistant(codex, 'More work. '.repeat(24), 8400), timestamp: Date.now() + 1 });
  const next = await f.reopen({ ...claude, contextWindow: 8500 });
  await next.prompt('Switch.');
  assert.equal(f.handoffs.length, 1);
  assert.equal(f.handoffs[0].model.id, codex.id);
  assert.equal(f.native.length, 2);
  assert(f.native[1].request.frames, 'Claude Code finished the cut');
  assert.match(JSON.stringify(f.native[1].request), /portable handoff/);
  assert.equal(f.sent.length, 1);
  assert(f.sent[0].messages, 'Anthropic received the turn');
  assert.doesNotMatch(JSON.stringify(f.sent), /encrypted-test|native checkpoint/);
});

test('failed handoff aborts the destination request and is not cached', async (t) => {
  const options = { handoff: (m) => ({ ...assistant(m, 'partial'), stopReason: 'length' }) };
  const f = await fixture(t, codex, options);
  await f.session.compact();
  const next = await f.reopen(claude);
  await next.prompt('Switch.');
  assert.equal(f.sent.length, 0);
  assert.equal(f.handoffs.length, 1);
  delete options.handoff;
  await next.prompt('Try again.');
  assert.equal(f.handoffs.length, 2);
  assert.match(JSON.stringify(f.sent.at(-1)), /portable handoff/);
});

test('only an uncached handoff changes the working message while the source model runs', async (t) => {
  const working = [];
  const f = await fixture(t, codex, {
    ui: { setWorkingMessage: (message) => working.push(message) },
    handoff() {
      working.push('source request');
    },
  });
  await f.session.compact();
  const next = await f.reopen(anthropic);
  await next.prompt('Switch.');
  await next.prompt('Continue.');
  assert.deepEqual(working, [summarizing, 'source request', undefined]);
});

test('aborting a model switch keeps the submitted message but does not cache a partial handoff', async (t) => {
  const started = Promise.withResolvers();
  const gate = Promise.withResolvers();
  const options = {
    handoff() {
      started.resolve();
      return gate.promise;
    },
  };
  const f = await fixture(t, codex, options);
  await f.session.compact();
  const next = await f.reopen(anthropic);
  const prompt = next.prompt('Switch models.');
  await started.promise;
  const abort = next.abort();
  const late = assistant(codex, 'discard', 31);
  late.usage.cost.total = 0.25;
  gate.resolve(late);
  await Promise.all([prompt, abort]);
  const branch = next.sessionManager.getBranch();
  const users = branch.filter((e) => e.type === 'message' && e.message.role === 'user');
  assert.deepEqual(users.at(-1).message.content, text('Switch models.'));
  const charges = branch.filter(e => e.kind === 'native-compaction');
  assert.deepEqual(charges.map(e => [e.usage.totalTokens, e.usage.cost.total]), [[100, 0], [31, 0.25]]);
  assert(!branch.some((e) => e.customType === 'native-compaction:handoff'));
  assert.equal(f.sent.length, 0);
  delete options.handoff;
  await next.prompt('Retry.');
  assert.equal(f.handoffs.length, 2);
  assert.equal(f.sent.length, 1);
  assert.match(JSON.stringify(f.sent[0]), /portable handoff.*Retry\./);
});

test('concurrent readers share one handoff, but an edit during the request prevents persistence', async (t) => {
  const gate = Promise.withResolvers();
  const f = await fixture(t, codex, { handoff: () => gate.promise });
  await f.session.compact();
  const next = await f.reopen(claude);
  const read = () => next.extensionRunner.emitContext(next.messages);
  const readers = [read(), read()];
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(f.handoffs.length, 1);
  next.sessionManager.appendContextEdit(f.old, null);
  gate.resolve();
  const results = await Promise.all(readers);
  assert.doesNotMatch(JSON.stringify(results), /portable handoff/);
  assert(!next.sessionManager.getBranch().some((e) => e.customType === 'native-compaction:handoff'));
});

test('switching again during a handoff finishes it once, then sends the chat to the latest selection', async t => {
  const notices = [];
  const started = Promise.withResolvers();
  const gate = Promise.withResolvers();
  const f = await fixture(t, codex, {
    ui: { setWorkingMessage() {}, notify: message => notices.push(message) },
    handoff() {
      started.resolve();
      return gate.promise;
    },
  });
  await f.session.compact();
  const next = await f.reopen(claude);
  const prompt = next.prompt('Do not send this to the source.');
  await started.promise;
  await next.setModel(anthropic);
  gate.resolve();
  await prompt;
  assert(!f.handoffs[0].signal.aborted);
  assert.deepEqual(notices, []);
  assert.doesNotMatch(JSON.stringify(f.handoffs[0].request), /Do not send|Retained answer/);
  assert.equal(f.handoffs.length, 1);
  assert(next.sessionManager.getBranch().some(e => e.customType === 'native-compaction:handoff'));
  assert.equal(f.sent.length, 1);
  assert.match(JSON.stringify(f.sent[0].messages), /portable handoff.*Do not send/);
  assert.doesNotMatch(JSON.stringify(f.sent), /encrypted-test|native checkpoint/);
});

test('switching back to the source during a rate-limited chat handoff reuses the checkpoint', async t => {
  const f = await fixture(t, codex, {
    async handoff(m, opts) {
      await next.setModel(codex);
      await opts.onResponse?.({ status: 429, headers: {} }, m);
      return failure(m, 'Rate limit exceeded. Retry in 1s');
    },
  });
  await f.session.compact();
  const next = await f.reopen(claude);
  await next.prompt('Continue.');
  assert.equal(f.handoffs.length, 1);
  assert.equal(f.sent.length, 1);
  assert.deepEqual(f.sent[0].input.filter(x => x.type === 'compaction'), [item]);
  assert.match(JSON.stringify(f.sent[0]), /Continue\./);
  assert.equal(next.getLastAssistantText(), 'new response');
});

test('a different source endpoint cannot receive the checkpoint, even for text compaction', async (t) => {
  const f = await fixture(t, { ...codex, baseUrl: 'https://other.invalid' });
  await f.session.compact();
  f.sm.appendMessage(user('Earlier note'));
  f.sm.appendMessage(assistant(codex, 'Another answer. '.repeat(24)));
  const next = await f.reopen(claude);
  await assert.rejects(next.compact('only files'), /cancelled/i);
  assert.equal(f.handoffs.length + f.sent.length, 0);
  assert.equal(getLatestCompactionEntry(next.sessionManager.getBranch()).summary, deferred);
});

test('custom instructions and unpatched Claude stay on Pi', async (t) => {
  const f = await fixture(t, codex, { enabled: false });
  await f.session.prompt('task');
  await f.session.compact('include only files');
  assert.equal(f.native.length, 0);
  const other = await fixture(t, claude, { patched: false });
  await other.session.compact();
  assert.equal(other.native.length, 0);
  assert(other.sent.length > 0);
  assert(other.sent.every((req) => !req.compaction));
});

const rejected = '400 invalid_encrypted_content';
const failure = (m, errorMessage) => ({ ...assistant(m, ''), content: [], stopReason: 'error', errorMessage });

async function cacheHandoff(f) {
  const other = await f.reopen(claude);
  await other.extensionRunner.emitContext(other.messages);
  assert.equal(f.handoffs.length, 1);
  return other.sessionManager;
}

for (const [model, reason, options] of [
  [anthropic, 'alternative', { responseModel: 'alternative' }],
  [codex, '529 Overloaded', { cutError: '529 Overloaded', status: 529 }],
  [claude, 'billing diagnostic', { cutError: billing }],
]) {
  test(`${model.provider}: ${reason} at the threshold uses text and finishes the tool loop once`, async t => {
    const notices = [];
    const f = await fixture(t, model, {
      ...options,
      ui: { notify: (message, level) => notices.push({ message, level }) },
      answer(m, _, n) {
        if (n === 1) return {
          ...assistant(m, '', 9100), stopReason: 'toolUse',
          content: [{ type: 'toolCall', id: 'history-1', name: 'history', arguments: {} }],
        };
        return assistant(m, `result ${n}`);
      },
    });
    await f.session.prompt('Start.');
    assert.equal(f.native.length, 1);
    assert.equal(f.handoffs.length, 0);
    assert.equal(f.sent.length, 3); // Initial chat, text summary, final chat.
    const branch = f.sm.getBranch();
    assert.equal(branch.filter(e => e.message?.role === 'toolResult').length, 1);
    assert.equal(branch.filter(e => e.type === 'compaction').length, 1);
    assert.deepEqual(branch.filter(e => e.kind === 'native-compaction').map(e => e.usage.totalTokens), [100]);
    const cut = getLatestCompactionEntry(branch);
    assert.equal(cut.details?.native, undefined);
    assert.match(cut.summary, /result 2/);
    assert.doesNotMatch(JSON.stringify(f.sent), /signed-test/);
    assert.deepEqual(f.session.messages.at(-1).content, text('result 3'));
    assert.equal(notices.length, 1);
    assert.equal(notices[0].level, 'warning');
    assert(notices[0].message.includes(options.cutError ?? reason));
    assert.match(notices[0].message, /Pi text summary.*charges/i);
  });
}

test('a routed response is billed to the responder but cannot create a native checkpoint for the requested model', async t => {
  const cost = { input: 3, output: 17, cacheRead: 1, cacheWrite: 5 };
  const target = { provider: 'anthropic', model: 'alternative', cost };
  const model = { ...anthropic, compat: { ...anthropic.compat, allowedFallbackModels: [target] } };
  const f = await fixture(t, model, { responseModel: target.model });
  const result = await f.session.compact();
  assert.match(result.summary, /new response/);
  const charges = f.sm.getBranch().filter(e => e.kind === 'native-compaction');
  assert.equal(charges.length, 1);
  assert.equal(charges[0].model, target.model);
  assert.ok(Math.abs(charges[0].usage.cost.total - (95 * 3 + 5 * 17) / 1e6) < 1e-10);
  assert.equal(getLatestCompactionEntry(f.sm.getBranch()).details?.native, undefined);
  assert.equal(f.native.length, 1);
  assert.ok(f.sent.length > 0);
});

for (const [history, mode] of [
  ['handoff', 'manual'], ['handoff', 'threshold'], ['handoff', 'unapproved'], ['handoff', 'failed'],
  ['signed', 'manual'], ['signed', 'threshold'], ['signed', 'unapproved'], ['signed', 'failed'], ['signed', 'changed'],
  ['disabled', 'manual'], ['disabled', 'threshold'],
]) {
  test('routed compaction after a previous checkpoint: ' + history + ', ' + mode, async t => {
    const cost = { input: 3, output: 17, cacheRead: 1, cacheWrite: 5 };
    const target = { provider: 'anthropic', model: 'alternative', cost };
    const model = { ...anthropic, compat: { ...anthropic.compat, allowedFallbackModels: [target] } };
    const options = {
      handoff: m => assistant(m, 'Verified source summary'), block: { encrypted_content: 'sealed-signed-state' },
    };
    let preparation;
    if (mode === 'changed') options.beforeCheckpoints = pi => {
      pi.on('session_before_compact', event => { preparation = event.preparation; });
    };
    const source = history === 'handoff' ? codex : model;
    const f = await fixture(t, source, options);
    await prepareSecondCut(f, source);
    options.block = { content: 'Discarded routed answer' };
    if (history === 'disabled') f.sm.appendCustomEntry('native-compaction:rejected', {
      id: getLatestCompactionEntry(f.sm.getBranch()).id,
    });
    options.responseModel = mode === 'unapproved' ? 'unknown' : target.model;
    if (mode === 'failed') Object.assign(options, {
      rejectSecondCut: '529 Overloaded', cutFailure: { responseModel: target.model },
    });
    if (mode === 'threshold') {
      f.sm.appendMessage(user('Recent work.'));
      f.sm.appendMessage({ ...assistant(model, 'Large reply.', 9900), timestamp: Date.now() + 1 });
    }
    const next = await f.reopen(model);
    if (mode === 'manual' || mode === 'threshold') {
      if (mode !== 'threshold') await next.compact();
      await next.prompt('Continue after switch.');
      const cut = getLatestCompactionEntry(next.sessionManager.getBranch());
      assert.equal(cut.details?.native, undefined);
      assert.match(cut.summary, /new response/);
      assert.match(JSON.stringify(f.sent), source === codex ? /Verified source summary.*After first cut/ : /portable handoff.*After first cut/);
      assert.equal(JSON.stringify(f.sent).match(/Continue after switch/g)?.length, 1);
      assert.match(JSON.stringify(f.sent.at(-1)), /new response.*Continue after switch/);
      assert.doesNotMatch(JSON.stringify(f.sent), /encrypted-test|signed-test|sealed-signed-state|Discarded routed answer|native checkpoint|Old evidence A820/);
      const charge = next.sessionManager.getBranch().find(e => e.kind === 'native-compaction' && e.model === target.model);
      assert.ok(Math.abs(charge.usage.cost.total - (95 * 3 + 5 * 17) / 1e6) < 1e-10);
    } else {
      if (mode === 'changed') options.inspect = () => { preparation.previousSummary = 'Unverified replacement'; };
      await assert.rejects(next.compact(), /cancelled/i);
      assert.equal(f.sent.length, 0);
    }
    assert.equal(f.handoffs.length, source === codex ? 1 : 0);
    assert.equal(f.native.length, 2);
    for (const field of ['signed-test', 'sealed-signed-state'])
      assert.equal(JSON.stringify(f.native[1].request).includes(field), history === 'signed');
    assert.match(JSON.stringify(f.native[1].request), source === codex ? /Verified source summary/ : /portable handoff/);
    assert.doesNotMatch(JSON.stringify(f.native[1].request), /encrypted-test|native checkpoint|Old evidence A820/);
  });
}

// Even an explicitly listed responder cannot turn a native encrypted replay
// into text. A cached handoff is not the previous summary Pi prepared here.
for (const mode of ['encrypted', 'cached', 'disabled']) {
  test('routed encrypted checkpoint still stops: ' + mode, async t => {
    const target = { provider: codex.provider, model: 'alternative', cost: codex.cost };
    const model = { ...codex, compat: { ...codex.compat, allowedFallbackModels: [target] } };
    const options = {};
    const f = await fixture(t, model, options);
    await prepareSecondCut(f, model, mode !== 'encrypted');
    if (mode === 'disabled') f.sm.appendCustomEntry('native-compaction:rejected', {
      id: getLatestCompactionEntry(f.sm.getBranch()).id,
    });
    options.responseModel = target.model;
    await assert.rejects(f.session.compact(), /cancelled/i);
    assert.match(JSON.stringify(f.native[1].request), mode === 'disabled' ? /portable handoff/ : /encrypted-test/);
    assert.equal(f.handoffs.length + f.sent.length, 0);
  });
}

for (const model of [codex, anthropic]) {
  test(`${model.provider}: invalid replay metadata cannot block verified text`, async t => {
    const f = await fixture(t, model, { enabled: false });
    const { details, firstKeptEntryId, summary } = await f.session.compact();
    if (model === codex) delete details.window.users;
    else delete details.window.block.signature;
    const id = f.sm.appendCompaction(summary, firstKeptEntryId, 100, details);
    if (model === codex) f.sm.appendCustomEntry('native-compaction:handoff', { id, summary: 'portable handoff' });
    const next = await f.reopen(model);
    await next.prompt('Continue.');
    assert.match(JSON.stringify(f.sent[0]), /portable handoff/);
    assert.doesNotMatch(JSON.stringify(f.sent[0]), /native checkpoint|encrypted-test|"type":"compaction"/);
    await next.compact('only files');
    assert.match(JSON.stringify(f.sent.at(-1)), /portable handoff/);
    assert.equal(f.handoffs.length, 0);
  });
}

test('a cached handoff works without access to the source model', async t => {
  const f = await fixture(t, codex);
  await f.session.compact();
  await cacheHandoff(f);
  const next = await f.reopen(anthropic);
  t.mock.method(next.extensionRunner.getModelRegistry(), 'find', () => undefined);
  await next.prompt('Continue on another model.');
  assert.equal(f.handoffs.length, 1);
  assert.match(JSON.stringify(f.sent[0]), /portable handoff.*Retained answer/);
  assert.doesNotMatch(JSON.stringify(f.sent[0]), /encrypted-test|native checkpoint/);
});

test('a usage limit on the source model explains why chat and manual compaction stop', async t => {
  const notices = [];
  const reason = 'You have hit your ChatGPT usage limit.';
  const f = await fixture(t, codex, {
    enabled: false,
    ui: { setWorkingMessage() {}, notify: (message, level) => notices.push({ message, level }) },
    handoff: m => failure(m, reason),
  });
  await f.session.compact();
  const next = await f.reopen(claude);
  await next.prompt('Switch.');
  await assert.rejects(next.compact('only files'), /cancelled/i);
  assert.equal(f.handoffs.length, 2);
  assert.equal(f.sent.length, 0);
  assert.equal(notices.length, 2);
  for (const { message, level } of notices) {
    assert.equal(level, 'error');
    assert(message.includes(reason), message);
  }
});

for (const mode of ['missing', 'unconfigured', 'rejected', 'authentication failed', 'wrong response route', 'wrong responder', 'placeholder']) {
  test(`source handoff: ${mode} stops before the destination request`, async (t) => {
    const notices = [];
    const f = await fixture(t, codex, {
      enabled: false,
      ui: { setWorkingMessage() {}, notify: (message, level) => notices.push({ message, level }) },
      handoff(m) {
        if (mode === 'wrong response route') return assistant({ ...m, api: 'wrong' }, 'wrong route');
        if (mode === 'wrong responder') return { ...assistant(m, 'wrong route'), responseModel: 'unexpected' };
        if (mode === 'placeholder') return assistant(m, deferred);
        return failure(m, mode === 'rejected' ? rejected : '401 Unauthorized');
      },
    });
    await f.session.compact();
    const next = await f.reopen(claude);
    const registry = next.extensionRunner.getModelRegistry();
    if (mode === 'missing') t.mock.method(registry, 'find', () => undefined);
    if (mode === 'unconfigured') t.mock.method(registry, 'hasConfiguredAuth', (m) => m.provider !== codex.provider);
    await next.prompt('Switch.');
    assert.equal(f.handoffs.length, ['missing', 'unconfigured'].includes(mode) ? 0 : 1);
    assert.equal(f.sent.length, 0);
    assert.equal(notices.at(-1).level, 'error');
    const { message } = notices.at(-1);
    if (mode === 'rejected') {
      assert.match(message, /invalid_encrypted_content/);
      assert.match(message, /\/tree.*last.*reply before the rejection/i);
      assert.doesNotMatch(message, /restore access/i);
    } else assert.match(message, /couldn’t get a text summary.*original model/i);
    if (mode === 'authentication failed') assert.match(message, /401 Unauthorized.*restore access and retry/is);
    assert(!next.sessionManager.getBranch().some(e => e.customType === 'native-compaction:handoff'));
    const original = await f.reopen(codex);
    await original.prompt('Return.');
    if (mode === 'rejected') {
      assert.equal(f.sent.length, 0);
      assert.equal(f.handoffs.length, 1);
      assert.match(notices.at(-1).message, /\/tree.*last.*reply before the rejection/i);
    } else assert.match(JSON.stringify(f.sent[0]), /encrypted-test/);
  });
}

for (const aboveThreshold of [false, true]) {
  test(`rejected encrypted chat without text stops and stays stopped (above threshold: ${aboveThreshold})`, async t => {
    const notices = [];
    const f = await fixture(t, codex, {
      ui: { notify: message => notices.push(message) },
      answer: m => ({ ...failure(m, rejected), usage: assistant(m, '', aboveThreshold ? 9900 : 100).usage }),
    });
    await f.session.compact();
    await f.session.prompt('Resume A921');
    assert.equal(f.sent.length, 1);
    assert.match(JSON.stringify(f.sent[0]), /encrypted-test/);
    assert.match(notices.at(-1), /rejected.*no saved text summary.*\/tree/i);
    const next = await f.reopen(claude);
    await next.prompt('Do not lose context.');
    await assert.rejects(next.compact('only files'), /cancelled/i);
    assert.equal(f.sent.length, 1);
    assert.equal(f.handoffs.length, 0);
    assert.equal(f.native.length, 1);
  });
}

for (const mode of ['cached handoff', 'second rejection', 'above threshold', 'queued steer']) {
  test(`restored checkpoint rejection: one plain continuation (${mode})`, { timeout: 15000 }, async (t) => {
    const twice = mode === 'second rejection';
    const f = await fixture(t, codex, {
      answer(m, _, n) {
        if (n === 1 && mode === 'queued steer') void session.steer('Queued note');
        // Succeed on any extra attempt so a retry loop fails the count rather than hanging.
        if (n === 1 && mode === 'above threshold')
          return { ...failure(m, rejected), usage: assistant(m, '', m.contextWindow - 100).usage };
        return n === 1 || (twice && n === 2) ? failure(m, rejected) : assistant(m, 'Recovered');
      },
    });
    await f.session.compact();
    await cacheHandoff(f);
    const session = await f.reopen(codex);
    const events = [];
    session.subscribe(({ type }) => {
      if (['agent_end', 'auto_retry_start', 'agent_settled'].includes(type)) events.push(type);
    });
    await session.prompt('Resume A921');
    assert.deepEqual(f.sent[0].input.find((x) => x.type === 'compaction'), item);
    assert.equal(f.sent.length, 2);
    assert.deepEqual(events, ['agent_end', 'agent_end', 'agent_settled']);
    const expected = /portable handoff/;
    const retry = JSON.stringify(f.sent[1]);
    assert.match(retry, expected);
    assert.match(retry, /Retained answer.*Resume A921/);
    if (mode === 'queued steer') assert.match(retry, /Resume A921.*Queued note/);
    assert.equal(retry.match(/Resume A921/g)?.length, 1);
    assert.doesNotMatch(retry, /encrypted-test|native checkpoint|invalid_encrypted_content/);
    assert.equal(session.messages.at(-1).stopReason, twice ? 'error' : 'stop');
    if (!twice) {
      const reopened = await f.reopen(codex);
      await reopened.prompt('Later turn');
      assert.equal(f.sent.length, 3);
      assert.match(JSON.stringify(f.sent[2]), expected);
      assert.doesNotMatch(JSON.stringify(f.sent[2]), /encrypted-test|native checkpoint/);
    }
    assert.equal(f.native.length, 1);
    assert.equal(f.handoffs.length, 1);
  });
}

const lostBlock = 'Claude Code request lost a compaction block in user message 0';
const unresolved = 'tool_changes: tool_reference_unresolved';
for (const mode of ['one steer', 'three steers', 'deadline warning', 'late steer']) {
  test(`signed checkpoint rejection with ${mode} retries in text on the first queued turn`, async t => {
    const queued = mode === 'three steers' ? ['first steer', 'second steer', 'third steer'] : [mode];
    const f = await fixture(t, claude, {
      answer(m, request, n) {
        if (n === 1 && mode === 'deadline warning') {
          void next.sendCustomMessage({ customType: 'deadline', content: mode, display: true }, { triggerTurn: true });
        } else if (n === 1 && mode !== 'late steer') {
          for (const prompt of queued) void next.steer(prompt);
        }
        const reason = mode === 'one steer' ? unresolved : lostBlock;
        return JSON.stringify(request).includes('signed-test') ? failure(m, reason) : assistant(m, 'Recovered');
      },
    });
    await f.session.compact();
    const next = await f.reopen(claude);
    if (mode === 'late steer') next.subscribe(e => {
      if (e.type === 'agent_end' && f.sent.length === 1) void next.steer(mode);
    });
    await next.prompt('Resume signed turn.');
    assert.match(JSON.stringify(f.sent[0]), /signed-test/);
    assert.equal(f.sent.length, queued.length + 1);
    for (const [i, request] of f.sent.slice(1).entries()) {
      assert.doesNotMatch(JSON.stringify(request), /signed-test/);
      assert.match(JSON.stringify(request), /portable handoff.*Retained answer.*Resume signed turn/);
      assert.equal(request.frames.at(-1).message.content[0].text, queued[i]);
    }
    assert(!next.messages.some(m => m.stopReason === 'error'));
    assert.equal(next.messages.at(-1).stopReason, 'stop');
    assert(!next.extensionRunner.hasHandlers('turn_end'));
    assert(!next.extensionRunner.hasHandlers('agent_before_settle'));
  });
}

test('a failed text retry with a steer does not trigger another checkpoint retry', async t => {
  const f = await fixture(t, claude, {
    answer(m, _, n) {
      if (n === 1) void next.steer('Queued note');
      return n <= 2 ? failure(m, lostBlock) : assistant(m, 'Later reply');
    },
  });
  await f.session.compact();
  const next = await f.reopen(claude);
  await next.prompt('Resume.');
  assert.equal(f.sent.length, 2);
  assert.match(JSON.stringify(f.sent[1]), /portable handoff.*Queued note/);
  assert.doesNotMatch(JSON.stringify(f.sent[1]), /signed-test/);
  assert.equal(next.messages.at(-1).stopReason, 'error');
  assert.equal(next.messages.filter(m => m.stopReason === 'error').length, 1);
  await next.prompt('New request.');
  assert.equal(f.sent.length, 3);
  assert.doesNotMatch(JSON.stringify(f.sent[2]), /signed-test/);
});

for (const model of [codex, claude]) {
  test(`${model.provider}: an earlier message_end clone and turn_end note preserve rejection handling`, async t => {
    const f = await fixture(t, model, {
      beforeCheckpoints: pi => {
        pi.on('message_end', ({ message }) => ({ message: { ...message } }));
        pi.on('turn_end', ({ entries, outcome }) => outcome === 'error' ? {
          entries: [...entries, { type: 'custom_message', customType: 'note', content: 'note', display: false }],
        } : undefined);
      },
      answer(m, _, n) {
        if (n > 1) return assistant(m, 'Recovered');
        if (model === codex) void f.session.steer('Queued note');
        return failure(m, model === codex ? rejected : lostBlock);
      },
    });
    await f.session.compact();
    await f.session.prompt('Resume.');
    assert.equal(f.sent.length, model === codex ? 1 : 2);
    assert.match(JSON.stringify(f.sent[0]), model === codex ? /encrypted-test/ : /signed-test/);
    if (model === claude) {
      assert.match(JSON.stringify(f.sent[1]), /portable handoff/);
      assert.doesNotMatch(JSON.stringify(f.sent[1]), /signed-test/);
    }
    const reopened = await f.reopen(model);
    assert(reopened.sessionManager.getBranch().some(e => e.customType === 'note'));
    assert(reopened.sessionManager.getBranch().some(e => e.customType === 'native-compaction:rejected'));
  });
}

for (const [model, mode, replacement] of [
  [claude, 'success', assistant(claude, 'Replacement answer')],
  [codex, 'success without cached text', assistant(codex, 'Replacement answer')],
  [claude, 'unrelated error', failure(claude, '401 Unauthorized')],
  [claude, 'different model', { ...failure(claude, lostBlock), model: 'alternative' }],
  [claude, 'different responder', { ...failure(claude, lostBlock), responseModel: 'alternative' }],
  [claude, 'partial output', { ...failure(claude, lostBlock), content: text('Partial') }],
]) {
  test(`a later message_end handler replaces the rejection with ${mode}`, async t => {
    const reason = model === claude ? lostBlock : rejected;
    const f = await fixture(t, model, {
      answer: (m, _, n) => n === 1 ? failure(m, reason) : assistant(m, 'Later reply'),
      messageEnd: ({ message }) => message.errorMessage === reason ? { message: replacement } : undefined,
    });
    await f.session.compact();
    await f.session.prompt('Resume turn.');
    assert.equal(f.sent.length, 1);
    const reopened = await f.reopen(model);
    assert.deepEqual(reopened.messages.at(-1), replacement);
    assert(!reopened.sessionManager.getBranch().some(e => e.customType === 'native-compaction:rejected'));
    await reopened.prompt('Later turn.');
    assert.equal(f.sent.length, 2);
    assert.match(JSON.stringify(f.sent[1]), model === claude ? /signed-test/ : /encrypted-test/);
  });
}

test('cancellation before the failure is persisted leaves the signed checkpoint intact', async t => {
  const f = await fixture(t, claude, {
    answer: (m, _, n) => n === 1 ? failure(m, lostBlock) : assistant(m, 'Later reply'),
    messageEnd: ({ message }, ctx) => {
      if (message.errorMessage === lostBlock) ctx.abort();
    },
  });
  await f.session.compact();
  await f.session.prompt('Cancelled turn.');
  assert.equal(f.sent.length, 1);
  const reopened = await f.reopen(claude);
  await reopened.prompt('Later turn.');
  assert.equal(f.sent.length, 2);
  assert.match(JSON.stringify(f.sent[1]), /signed-test/);
});

for (const [cancel, reason] of [
  [true, '500 Internal Server Error: invalid compaction signature'],
  [true, '503 compaction service unavailable'],
  [false, '500 Internal Server Error: invalid compaction signature'],
]) {
  test(`Pi owns the retry for ${reason} (cancel: ${cancel})`, async t => {
    const f = await fixture(t, claude, {
      answer: (m, _, n) => n === 1 ? failure(m, reason) : assistant(m, 'Recovered'),
    });
    await f.session.compact();
    const next = await f.reopen(claude);
    const retries = [];
    next.subscribe(e => {
      if (cancel && e.type === 'auto_retry_start') queueMicrotask(() => next.abortRetry());
      if (e.type === 'auto_retry_end') retries.push(e.finalError ?? e.success);
    });
    await next.prompt('Resume signed turn.');
    assert.deepEqual(retries, [cancel ? 'Retry cancelled' : true]);
    assert.equal(f.sent.length, cancel ? 1 : 2);
    assert.match(JSON.stringify(f.sent[0]), /signed-test/);
    if (!cancel) {
      assert.match(JSON.stringify(f.sent[1]), /portable handoff.*Resume signed turn/);
      assert.doesNotMatch(JSON.stringify(f.sent[1]), /signed-test/);
    }
    assert.equal(next.sessionManager.getBranch().filter(e => e.type === 'context_edit').length, 1);
    if (cancel && reason.startsWith('503')) {
      const reopened = await f.reopen(claude);
      await reopened.prompt('Later turn.');
      assert.equal(f.sent.length, 2);
      assert.match(JSON.stringify(f.sent[1]), /signed-test/);
    }
  });
}

for (const steer of [false, true]) {
  test(`signed rejection after Pi exhausts retries recovers once (steer: ${steer})`, async t => {
    const f = await fixture(t, claude, {
      answer(m, _, n) {
        if (n === 1) return failure(m, '503 Service Unavailable');
        if (n === 2) {
          if (steer) void next.steer('Queued note');
          return failure(m, '500 Internal Server Error: invalid compaction signature');
        }
        return assistant(m, 'Recovered');
      },
    });
    await f.session.compact();
    const next = await f.reopen(claude);
    await next.prompt('Resume signed turn.');
    assert.deepEqual(f.sent.map(r => JSON.stringify(r).includes('signed-test')), [true, true, false]);
    assert.match(JSON.stringify(f.sent[2]), /portable handoff.*Resume signed turn/);
    if (steer) assert.equal(f.sent[2].frames.at(-1).message.content[0].text, 'Queued note');
    const reopened = await f.reopen(claude);
    assert(!reopened.messages.some(m => m.stopReason === 'error'));
    assert.deepEqual(reopened.messages.at(-1).content, text('Recovered'));
    const edits = reopened.sessionManager.getBranch().filter(e => e.type === 'context_edit');
    assert.equal(edits.length, 2);
    assert.notEqual(edits[0].targetId, edits[1].targetId);
  });
}

const invalidSignature = '400 Invalid compaction signature';
for (const [model, reason] of [
  [claude, lostBlock],
  [claude, unresolved],
  [claude, invalidSignature],
  [anthropic, 'messages.0.content.0: invalid compaction signature'],
  [anthropic, "Input tag 'compaction' does not match"],
]) {
  test(`${model.provider}: signed chat resumes once with saved text after ${reason}`, async (t) => {
    const f = await fixture(t, model, {
      answer: (m, _, n) => n === 1 ? failure(m, reason) : assistant(m, 'Recovered'),
    });
    await f.session.compact();
    const next = await f.reopen(model);
    await next.prompt('Resume signed turn.');
    assert.equal(f.sent.length, 2);
    assert.match(JSON.stringify(f.sent[0]), /signed-test/);
    assert.match(JSON.stringify(f.sent[1]), /portable handoff.*Retained answer.*Resume signed turn/);
    assert.doesNotMatch(JSON.stringify(f.sent[1]), /signed-test|native checkpoint/);
    assert.equal(next.messages.at(-1).stopReason, 'stop');
    assert.equal(f.handoffs.length, 0);
  });
}

for (const model of [codex, claude, anthropic]) {
  test(`${model.provider}: rejection during a second direct cut gives Pi real text`, async (t) => {
    const f = await fixture(t, model, {
      enabled: false, rejectSecondCut: model === codex ? rejected : invalidSignature,
    });
    await f.session.compact();
    if (model === codex) await cacheHandoff(f);
    const session = await f.reopen(model);
    session.sessionManager.appendMessage(user('After first cut'));
    session.sessionManager.appendMessage(assistant(model, 'Another answer. '.repeat(24)));
    const result = await session.compact();
    assert.equal(f.native.length, 2);
    assert.match(JSON.stringify(f.native[1].request), model === codex ? /encrypted-test/ : /signed-test/);
    assert.equal(f.handoffs.length, model === codex ? 1 : 0);
    assert.equal(result.details?.native, undefined);
    assert.doesNotMatch(JSON.stringify(f.sent), /encrypted-test|signed-test|native checkpoint/);
    assert.match(JSON.stringify(f.sent), /<previous-summary>\\nportable handoff\\n<\/previous-summary>/);
  });
}

async function prepareSecondCut(f, model, cached = false) {
  await f.session.compact();
  if (cached) f.sm.appendCustomEntry('native-compaction:handoff', {
    id: getLatestCompactionEntry(f.sm.getBranch()).id, summary: 'portable handoff',
  });
  f.sm.appendMessage(user('After first cut'));
  f.sm.appendMessage(assistant(model, 'Another answer. '.repeat(24)));
}

for (const [model, error, cached = false, status] of [
  [codex, 'Request timed out'],
  [codex, '529 Overloaded', false, 529],
  [codex, '529 Overloaded', true, 529],
  [codex, '401 Unauthorized', true], // Error prose alone is not an HTTP status.
  [codex, rejected, true], // Another encrypted item makes attribution ambiguous.
  [anthropic, '503 compaction service unavailable'],
  [claude, billing],
  [claude, "400 Invalid schema for function 'compaction': missing required property"],
  [anthropic, 'Feature unavailable on this account', false, 403],
]) {
  test(`${model.provider}: second cut uses Pi text after ${error} (cached: ${cached})`, async t => {
    const notices = [];
    const f = await fixture(t, model, {
      rejectSecondCut: error, status, ui: { setWorkingMessage() {}, notify: message => notices.push(message) },
      extraInput: error === rejected ? [{ type: 'reasoning', encrypted_content: 'also encrypted' }] : [],
    });
    await prepareSecondCut(f, model, cached);
    const result = await f.session.compact();
    assert.equal(f.native.length, 2);
    assert.match(JSON.stringify(f.native[1].request), model === codex ? /encrypted-test/ : /signed-test/);
    assert.equal(f.handoffs.length, model === codex && !cached ? 1 : 0);
    assert.equal(f.sent.length, 2); // Pi splits history and the current turn.
    assert.match(JSON.stringify(f.sent[0]), /<previous-summary>\\nportable handoff\\n<\/previous-summary>/);
    assert.doesNotMatch(JSON.stringify(f.sent), /encrypted-test|signed-test|native checkpoint/);
    assert.equal(result.details?.native, undefined);
    assert.match(result.summary, /new response/);
    assert(notices.some(message => message.includes(error)));
    assert(!f.sm.getBranch().some(e => e.customType === 'native-compaction:rejected'));
  });
}

for (const [status, cached] of [[401, true], [402, false]]) {
  test(`HTTP ${status} on an encrypted cut stops before handoff or summary`, async t => {
    const notices = [];
    const f = await fixture(t, codex, {
      rejectSecondCut: 'Request denied', status, ui: { notify: message => notices.push(message) },
    });
    await prepareSecondCut(f, codex, cached);
    await assert.rejects(f.session.compact(), /cancelled/i);
    assert.equal(f.native.length, 2);
    assert.equal(f.handoffs.length + f.sent.length, 0);
    assert.match(notices.at(-1), /Request denied/);
    assert(!f.sm.getBranch().some(e => e.customType === 'native-compaction:rejected'));
  });
}

for (const cutFailure of [{ stopReason: 'aborted' }, { responseModel: 'unexpected' }]) {
  test(`no text fallback on a failed cut with ${JSON.stringify(cutFailure)}`, async t => {
    const f = await fixture(t, codex, { cutError: 'Request timed out', cutFailure });
    await assert.rejects(f.session.compact(), /cancelled/i);
    assert.equal(f.native.length, 1);
    assert.equal(f.sent.length, 0);
  });
}

for (const [payload, cause] of [
  [undefined, 'Missing local configuration'],
  [{ model: 'other', input: [] }, 'The model or provider changed during the request'],
  [{}, 'The provider request has no conversation input'],
]) {
  test(`a local failure serialized as a provider error stops: ${cause}`, async t => {
    const notices = [];
    const f = await fixture(t, codex, { ui: { notify: message => notices.push(message) } });
    let calls = 0;
    f.runtime.streamSimple = (m, _, opts) => ({
      async result() {
        calls++;
        try {
          if (!payload) throw new Error(cause);
          await opts.onPayload(payload, m);
        } catch (error) {
          return failure(m, error.message);
        }
        assert.fail('Expected local validation to fail');
      },
    });
    await assert.rejects(f.session.compact(), /cancelled/i);
    assert.equal(calls, 1);
    assert(notices.at(-1).includes(cause));
  });
}

async function overloadedCheckpoint(t, {
  status = 529, usage = 9100, change, error = '529 Overloaded', override, second, retry, compactTurn, native = '503 Service Unavailable',
} = {}) {
  const notices = [];
  const f = await fixture(t, codex, {
    rejectSecondCut: native, status: 503, compactTurn,
    ui: { setWorkingMessage() {}, notify: (message, level) => notices.push({ message, level }) },
    async handoff(m, opts) {
      if (status) await opts.onResponse?.({ status, headers: {} }, m);
      await change?.(f);
      return { ...failure(m, error), ...override };
    },
    answer(m, _, n) {
      if (retry && n === 2) return failure(m, '503 Service Unavailable');
      if (retry && n > 2) n--; // The retry repeats the failed step.
      if (n === 2 && second) return second(m);
      if (n <= 2) return {
        ...assistant(m, '', usage), stopReason: 'toolUse',
        // Pi ignores usage timestamped at or before the cut, even in the same millisecond.
        timestamp: Math.max(Date.now(), Date.parse(getLatestCompactionEntry(f.sm.getBranch()).timestamp) + 1),
        content: [{ type: 'toolCall', id: `history-${n}`, name: n === compactTurn ? 'compact' : 'history', arguments: {} }],
      };
      return assistant(m, `result ${n}`, n === 3 && !compactTurn ? usage : 100);
    },
  });
  await prepareSecondCut(f, codex);
  f.session.refreshContext();
  return { ...f, notices };
}

test('overloaded handoff keeps the encrypted tool loop running until settlement, then retries compaction', async t => {
  const f = await overloadedCheckpoint(t, { change: f => f.session.steer('Queued note') });
  const executions = [];
  f.session.subscribe(e => {
    if (e.type === 'tool_execution_end') executions.push(e.toolCallId);
  });
  await f.session.prompt('Start.');
  assert.equal(f.native.length, 2);
  assert.equal(f.handoffs.length, 1);
  assert.equal(f.sent.length, 3);
  assert.deepEqual(executions, ['history-1', 'history-2']);
  for (const request of f.sent) assert.deepEqual(request.input.filter(x => x.type === 'compaction'), [item]);
  assert.doesNotMatch(JSON.stringify(f.sent), /native checkpoint/);
  assert.deepEqual(f.sent.map(request => JSON.stringify(request).match(/Queued note/g)?.length ?? 0), [0, 1, 1]);
  assert.deepEqual(f.sent.map(req => JSON.stringify(req).match(/529 Overloaded/g)?.length ?? 0), [0, 1, 0]);
  assert.match(JSON.stringify(f.sent[1]), /Compaction failed: 529 Overloaded.*context is unchanged.*Automatic attempts resume next run or when the window fills/);
  assert.deepEqual(f.session.messages.at(-1).content, text('result 3'));
  assert.equal(f.sm.getBranch().filter(e => e.type === 'compaction').length, 1);
  assert(!f.sm.getBranch().some(e => ['native-compaction:rejected', 'native-compaction:handoff'].includes(e.customType)));
  assert(f.notices.some(n => n.level === 'warning' && n.message.includes('529 Overloaded')));
  await f.session.prompt('Next.');
  assert.equal(f.native.length, 3);
  assert.equal(f.handoffs.length, 1);
  assert.equal(f.sent.length, 4);
  assert.doesNotMatch(JSON.stringify(f.sent[3]), /529 Overloaded/);
  assert.deepEqual(f.session.messages.at(-1).content, text('result 4'));
});

test('a postponed cut remains visible through a failed chat request until the first successful tool turn', async t => {
  const f = await overloadedCheckpoint(t, { retry: true });
  const retries = [];
  f.session.subscribe(e => { if (e.type === 'auto_retry_end') retries.push(e.success); });
  await f.session.prompt('Start.');
  assert.deepEqual(retries, [true]);
  assert.equal(f.handoffs.length, 1);
  assert.equal(f.native.length, 2);
  const notices = f.sent.map(req => req.input.filter(item => JSON.stringify(item).includes('Automatic attempts resume')));
  assert.deepEqual(notices.map(items => items.length), [0, 1, 1, 0]);
  assert.deepEqual(notices[2], notices[1]);
  assert.match(JSON.stringify(notices[2]), /529 Overloaded/);
  assert.equal(f.session.getLastAssistantText(), 'result 3');
});

for (const [status, error] of [[null, 'fetch failed'], [200, 'server_is_overloaded']]) {
  test(`handoff can fail temporarily without an HTTP error: ${error}`, async t => {
    const f = await overloadedCheckpoint(t, { status, error });
    await f.session.prompt('Start.');
    assert.equal(f.handoffs.length, 1);
    assert.deepEqual(f.session.messages.at(-1).content, text('result 3'));
  });
}

for (const change of [undefined, f => f.session.setModel(codex)]) {
  test(`a temporarily rate-limited handoff resumes once with the usable checkpoint and original reason: ${change ? 'reselect' : 'unchanged'}`, async t => {
    const error = 'Rate limit exceeded. Retry in 1s';
    const f = await overloadedCheckpoint(t, { compactTurn: 1, status: 429, error, change, second: m => assistant(m, 'Finished.') });
    await f.session.prompt('Start.');
    assert.equal(f.native.length, 2);
    assert.equal(f.handoffs.length, 1);
    assert.equal(f.sent.length, 2);
    assert.deepEqual(f.sent[1].input.filter(x => x.type === 'compaction'), [item]);
    assert(JSON.stringify(f.sent[1]).includes(error));
    assert.equal(JSON.stringify(f.sent[1]).match(/Automatic attempts resume/g)?.length, 1);
    assert.equal(f.session.getLastAssistantText(), 'Finished.');
  });
}

for (const enabled of [false, true]) {
  test(`below-threshold compact() reports a pause only when automatic compaction is enabled: ${enabled}`, async t => {
    const f = await overloadedCheckpoint(t, { compactTurn: 1, usage: 100, second: m => assistant(m, 'Finished.') });
    f.session.setAutoCompactionEnabled(enabled);
    await f.session.prompt('Start.');
    const notice = f.sent[1].input.at(-1).content[0].text;
    assert.match(notice, /529 Overloaded.*\nThe earlier context is unchanged/);
    assert.equal(notice.includes('Automatic attempts resume'), enabled);
    assert.equal(f.sent.length, 2);
  });
}

test('a raw provider error body cannot fill the retained context in the failure notification', async t => {
  const error = '503 Service Unavailable ' + 'x'.repeat(80000);
  const f = await overloadedCheckpoint(t, { compactTurn: 1, status: 503, error, second: m => assistant(m, 'Finished.') });
  await f.session.prompt('Start.');
  assert.equal(f.sent.length, 2);
  const notice = f.sent[1].input.at(-1).content[0].text;
  assert.match(notice, /503 Service Unavailable.*…\nThe earlier context is unchanged/);
  assert(notice.length < 650);
  assert(f.notices.some(n => n.message.includes(error)));
});

test('native cut replays a late settings update immediately before the first retained response', async t => {
  const requests = [];
  const f = await fixture(t, codex, {
    system: (await import('../../extensions/system.ts')).default,
    compactTurn: 3,
    inspect: messages => requests.push(structuredClone(messages)),
    answer(m, _, n) {
      if (n === 2) f.session.setAutoCompactionEnabled(false);
      if (n > 3) return assistant(m, 'Finished.');
      return { ...assistant(m, ''), stopReason: 'toolUse',
        content: [{ type: 'toolCall', id: `step-${n}`, name: n === 3 ? 'compact' : 'session', arguments: {} }] };
    },
  });
  await f.session.prompt('Start.');
  assert.equal(f.session.getLastAssistantText(), 'Finished.');
  assert.equal(f.native.length, 1);
  assert.match(requests[2].at(-1).sections.bitter_compaction, /Automatic compaction is disabled/);
  assert.deepEqual(requests[3], requests[2]);
});

test('a later standalone compact() still gets a fresh attempt and resumes after postponement', async t => {
  const f = await overloadedCheckpoint(t, { compactTurn: 2 });
  await f.session.prompt('Start.');
  assert.equal(f.handoffs.length, 1);
  assert.equal(f.native.length, 3);
  assert.equal(f.sm.getBranch().filter(e => e.type === 'compaction').length, 2);
  assert.deepEqual(f.session.messages.at(-1).content, text('result 3'));
});

test('pre-prompt overload does not drop the prompt or repeat the handoff', async t => {
  let before;
  const f = await overloadedCheckpoint(t, { change: f => { before = f.sent.length; } });
  f.sm.appendMessage({ ...assistant(codex, 'Large reply.', 9100), timestamp: Date.now() + 1 });
  f.session.refreshContext();
  await f.session.prompt('Begin A721');
  assert.equal(before, 0);
  assert.equal(f.native.length, 2);
  assert.equal(f.handoffs.length, 1);
  assert.equal(f.sent.length, 3);
  assert.equal(JSON.stringify(f.sent[0]).match(/Begin A721/g)?.length, 1);
  assert.match(JSON.stringify(f.sent[0]), /529 Overloaded.*Automatic attempts resume/);
  assert.doesNotMatch(JSON.stringify(f.sent.slice(1)), /529 Overloaded/);
  assert.deepEqual(f.sent[0].input.find(x => x.type === 'compaction'), item);
});

test('manual compaction reports an overloaded handoff instead of postponing', async t => {
  const f = await overloadedCheckpoint(t);
  await assert.rejects(f.session.compact(), /cancelled/i);
  assert.equal(f.native.length, 2);
  assert.equal(f.handoffs.length, 1);
  assert.equal(f.sent.length, 0);
  assert.equal(f.notices.at(-1).level, 'error');
});

test('a threshold handoff denial explains only the aborted tool loop', async t => {
  const f = await overloadedCheckpoint(t, { status: 403, error: 'Access denied J891' });
  await f.session.prompt('Start.');
  const reply = f.session.messages.at(-1);
  assert.equal(reply.stopReason, 'aborted');
  assert.match(reply.errorMessage, /Access denied J891/);
  assert.equal(reply.errorMessage, f.notices.at(-1).message);
  f.session.setAutoCompactionEnabled(false);
  f.session.subscribe(e => { if (e.type === 'agent_start') void f.session.abort(); });
  await f.session.prompt('Unrelated cancellation.');
  const cancelled = f.session.messages.at(-1);
  assert.equal(cancelled.stopReason, 'aborted');
  assert.doesNotMatch(cancelled.errorMessage ?? '', /Access denied J891/);
  assert.equal(f.handoffs.length, 1);
  assert.equal(f.sent.length, 1);
});

test('a postponed cut runs again if the next reply fills the window', async t => {
  const f = await overloadedCheckpoint(t, { second: m => assistant(m, 'Full.', m.contextWindow) });
  await f.session.prompt('Start.');
  assert.equal(f.native.length, 3);
  assert.equal(f.handoffs.length, 1);
  assert.equal(f.sent.length, 2);
  assert.equal(f.sm.getBranch().filter(e => e.type === 'compaction').length, 2);
});

test('a postponed threshold cut does not suppress overflow recovery', async t => {
  const f = await overloadedCheckpoint(t, {
    second: m => failure(m, 'Your input exceeds the context window of this model.'),
  });
  const starts = [];
  f.session.subscribe(e => {
    if (e.type === 'compaction_start') starts.push(e.reason);
  });
  await f.session.prompt('Start.');
  assert.deepEqual(starts, ['threshold', 'overflow']);
  assert.equal(f.native.length, 2);
  assert.equal(f.handoffs.length, 2);
  assert.equal(f.sent.length, 2);
});

for (const [mode, options] of [
  ['unclassified error', { status: null, error: 'Request failed' }],
  ...[401, 402, 403].map(status => [`HTTP ${status}`, { status }]),
  ['exhausted quota', { status: 429, error: '429 Too many requests: insufficient_quota' }],
  ['unclassified 429', { status: 429, error: 'Request denied' }],
  ['usage denial', { error: '529 Overloaded: subscription_sharing_usage_limit_exceeded' }],
  ['native usage denial', { native: '503 Service Unavailable: insufficient_quota' }],
  ['rejected checkpoint', { error: rejected }],
  ['wrong responder', { override: { responseModel: 'unexpected' } }],
  ['wrong provider', { override: { provider: 'other' } }],
  ['aborted', { override: { stopReason: 'aborted' } }],
  ['window exhausted', { usage: codex.contextWindow }],
  ['reported overflow', { error: '503 Service Unavailable: input exceeds the context window' }],
  ['branch changed', { change: f => f.sm.branch(getLatestCompactionEntry(f.sm.getBranch()).id) }],
  ['history edited', { change: f => f.sm.appendContextEdit(f.old, null) }],
  ['cancelled', { change: f => f.session.abortCompaction() }],
  ['model changed', { change: f => f.session.setModel(anthropic) }],
]) {
  test(`threshold handoff stops the tool loop: ${mode}`, async t => {
    const f = await overloadedCheckpoint(t, options);
    await f.session.prompt('Start.');
    assert.equal(f.native.length, 2);
    assert.equal(f.handoffs.length, 1);
    assert.equal(f.sent.length, 1);
    assert.equal(f.sm.getBranch().filter(e => e.type === 'compaction').length, 1);
  });
}

test('a failed source handoff after native timeout never feeds Pi a placeholder', async t => {
  const f = await fixture(t, codex, {
    rejectSecondCut: 'Request timed out', handoff: m => failure(m, 'Source unavailable'),
  });
  await prepareSecondCut(f, codex);
  await assert.rejects(f.session.compact(), /cancelled/i);
  assert.equal(f.native.length, 2);
  assert.equal(f.handoffs.length, 1);
  assert.equal(f.sent.length, 0);
  assert(!f.sm.getBranch().some(e => e.customType === 'native-compaction:handoff'));
});

test('a failed Pi summary after native timeout does not recurse', async t => {
  const f = await fixture(t, codex, {
    cutError: 'Request timed out', answer: m => failure(m, 'Summary failed'),
  });
  await assert.rejects(f.session.compact(), /Summary failed/);
  assert.equal(f.native.length, 1);
  assert.equal(f.sent.length, 1);
  assert.equal(getLatestCompactionEntry(f.sm.getBranch()), null);
});

test('direct cuts and handoffs use the same timeout as ordinary chat without provider retries', async t => {
  for (const [provider, idle] of [[12345, 43000], [undefined, 43000], [undefined, 0]]) {
    const calls = [];
    const f = await fixture(t, codex, {
      providerRetry: { timeoutMs: provider }, idleTimeout: idle,
      inspect: (_, opts) => calls.push(opts),
    });
    await f.session.prompt('Before.');
    await f.session.compact();
    const next = await f.reopen(claude);
    await next.prompt('After.');
    assert.equal(f.handoffs.length, 1);
    assert.equal(calls.length, 4);
    assert.deepEqual(calls.map(o => o.timeoutMs), Array(4).fill(calls[0].timeoutMs));
    assert.deepEqual(calls.slice(1, 3).map(o => o.maxRetries), [0, 0]);
  }
});

test('rejected encrypted cut without a handoff stops before Pi can summarize', async t => {
  const notices = [];
  const f = await fixture(t, codex, { rejectSecondCut: rejected, ui: { notify: message => notices.push(message) } });
  await prepareSecondCut(f, codex);
  await assert.rejects(f.session.compact(), /cancelled/i);
  assert.match(notices.at(-1), /invalid_encrypted_content/);
  await assert.rejects(f.session.compact('only files'), /cancelled/i);
  await f.session.prompt('Do not continue.');
  assert.equal(f.native.length, 2);
  assert.equal(f.sent.length + f.handoffs.length, 0);
});

for (const [model, errorMessage, extraInput] of [
  [codex, rejected, [{ type: 'reasoning', id: 'rs_test', encrypted_content: 'encrypted-reasoning' }]],
  [claude, "400 Invalid schema for function 'compaction': missing required property"],
  [claude, '503 compaction service unavailable'],
  [codex, '401 Unauthorized'],
  [codex, '402 Payment Required: insufficient credits'],
  [codex, '503 Service Unavailable'],
  [codex, '400 Invalid tool arguments: missing required property "slug"'],
  [claude, billing],
]) {
  test(`restored checkpoint: no fallback on ${extraInput ? 'ambiguous ' : ''}${errorMessage}`, async (t) => {
    const attempts = errorMessage.startsWith('503') ? 2 : 1; // Allow Pi's configured transient retry.
    const f = await fixture(t, model, {
      extraInput,
      answer: (m, _, n) => (n <= attempts ? failure(m, errorMessage) : assistant(m, 'Unexpected retry')),
    });
    await f.session.compact();
    const session = await f.reopen(model);
    await session.prompt('Continue.');
    assert.equal(f.sent.length, attempts);
    for (const request of f.sent) assert.match(JSON.stringify(request), model === claude ? /signed-test/ : /encrypted-test/);
    if (extraInput) assert.match(JSON.stringify(f.sent[0]), /encrypted-reasoning/);
    assert.equal(f.native.length, 1);
    assert.equal(f.handoffs.length, 0);
  });
}

test('ambiguous encrypted reasoning does not disable a checkpoint even with a cached handoff', async t => {
  const options = {
    extraInput: [{ type: 'reasoning', encrypted_content: 'encrypted-reasoning' }],
    answer: (m, _, n) => n === 1 ? failure(m, rejected) : assistant(m, 'Later reply'),
  };
  const f = await fixture(t, codex, options);
  await f.session.compact();
  await cacheHandoff(f);
  const next = await f.reopen(codex);
  await next.prompt('Continue.');
  assert.equal(f.sent.length, 1);
  assert.match(JSON.stringify(f.sent[0]), /encrypted-reasoning.*encrypted-test/);
  options.extraInput = [];
  const reopened = await f.reopen(codex);
  await reopened.prompt('Later turn.');
  assert.equal(f.sent.length, 2);
  assert.deepEqual(f.sent[1].input.find(x => x.type === 'compaction'), item);
  assert.equal(f.handoffs.length, 1);
});

test('a 503 retry, reopen and subsequent cut all keep the encrypted checkpoint', async (t) => {
  const f = await fixture(t, codex, {
    answer(m, _, n) {
      if (n === 1)
        return { ...assistant(m, ''), stopReason: 'error', errorMessage: '503 Service Unavailable' };
      return assistant(m, 'New answer. '.repeat(24));
    },
  });
  await f.session.compact();
  const events = [];
  f.session.subscribe((e) => events.push(e.type));
  await f.session.prompt('retry me');
  assert(events.includes('auto_retry_start'));
  assert.equal(f.sent.length, 2);
  assert(f.sm.getBranch().some((e) => e.type === 'context_edit'));
  const next = await f.reopen(codex);
  await next.prompt('continue');
  await next.compact();
  assert.equal(f.native.length, 2);
  for (const request of [...f.sent, f.native[1].request]) {
    assert.match(JSON.stringify(request), /encrypted-test/);
    assert.doesNotMatch(JSON.stringify(request), /native checkpoint/);
  }
  assert.equal(f.handoffs.length, 0);
});

for (const reason of ['overflow', 'length']) {
  test(`${reason} recovery after a cut gives Pi real history exactly once`, async (t) => {
    const model = { ...codex, maxTokens: 400 };
    const f = await fixture(t, model, {
      answer(m, _, n) {
        if (n > 1) return assistant(m, 'Recovered');
        const reply = { ...assistant(m, 'partial'), timestamp: Date.now() + 1 };
        if (reason === 'length') return { ...reply, stopReason: 'length' };
        const errorMessage = 'Your input exceeds the context window of this model.';
        return { ...reply, stopReason: 'error', errorMessage };
      },
    });
    await f.session.compact();
    await f.session.prompt('follow-up'.repeat(60));
    assert.equal(f.handoffs.length, 1);
    assert.match(JSON.stringify(f.sent[1]), /portable handoff/);
    assert.doesNotMatch(JSON.stringify(f.sent), /native checkpoint/);
    assert.equal(f.session.messages.at(-1).stopReason, 'stop');
  });
}

test('editing the first retained entry preserves a cached handoff without reviving that entry', async (t) => {
  const f = await fixture(t, codex);
  const { firstKeptEntryId } = await f.session.compact();
  const next = await f.reopen(claude);
  await next.prompt('switch');
  next.sessionManager.appendContextEdit(firstKeptEntryId, null);
  next.refreshContext();
  await next.prompt('after edit');
  assert.equal(f.handoffs.length, 1);
  assert.match(JSON.stringify(f.sent.at(-1)), /portable handoff/);
  assert.doesNotMatch(JSON.stringify(f.sent.at(-1)), /Retained answer|encrypted-test/);
});

test('a prepended message does not hide the checkpoint', async (t) => {
  const f = await fixture(t, codex, {
    context: ({ messages }) => ({ messages: [user('Extra context'), ...messages] }),
  });
  await f.session.compact();
  await f.session.prompt('continue');
  const wire = JSON.stringify(f.sent.at(-1));
  assert.match(wire, /Extra context.*encrypted-test/);
  assert.doesNotMatch(wire, /native checkpoint/);
});

for (const prior of [false, true]) {
  test(`virtual threshold compaction before the request preserves the turn (encrypted: ${prior})`, async t => {
    const f = await fixture(t, codex, {
      beforeCheckpoints: pi => {
        pi.on('session_compact', () => pi.appendEntry('cut-observed', {}));
      },
    });
    if (prior) {
      await f.session.compact();
      await f.session.prompt('More history.');
    }
    f.runtime.resolveModel = async () => ({ model: { ...codex, contextWindow: 1100 }, thinkingLevel: 'off' });
    await f.session.setModel({ ...codex, provider: 'virtual', api: 'pi-virtual', contextWindow: 0 });
    await f.session.prompt('Current prompt. '.repeat(260));
    assert.equal(f.handoffs.length, Number(prior));
    const cut = getLatestCompactionEntry(f.sm.getBranch());
    assert.equal(cut?.summary, 'new response');
    assert(f.sm.getBranch().some(e => e.parentId === cut.id && e.customType === 'cut-observed'));
    assert.equal(f.session.messages.at(-1).stopReason, 'stop');
    assert.match(JSON.stringify(f.sent.at(-1)), /Current prompt/);
  });
}

test('switching branches during context preparation aborts before checkpoint replay', async (t) => {
  let switched = false;
  const f = await fixture(t, codex, {
    context() {
      f.sm.branch(f.old);
      f.sm.appendCompaction(deferred, null, 100, {
        native: route(codex),
        window: { users: [], item: { ...item, encrypted_content: 'branch-B' } },
      });
      switched = true;
    },
  });
  await f.session.compact();
  await f.session.prompt('Continue A');
  assert(switched);
  assert.equal(f.sent.length + f.handoffs.length, 0);
});

for (const model of [codex, claude, anthropic]) {
  test(`${model.provider}: cache warming after a reload replays the checkpoint without a model warning`, async t => {
    const notices = [];
    let messages, opts;
    const f = await fixture(t, model, {
      ui: { notify: message => notices.push(message), setWorkingMessage() {} },
      inspect(context, options) { messages = context; opts = options; },
    });
    await f.session.compact();
    await f.session.prompt('continue');
    // Pi's cache warmer resends the last request without starting a turn.
    const warm = () => f.runtime.streamSimple(model, { messages }, { ...opts, signal: new AbortController().signal }).result();
    await warm();
    await f.session.reload();
    await warm();
    assert.equal(f.sent.length, 3);
    assert(JSON.stringify(f.sent[0]).includes(model === codex ? item.encrypted_content : block.signature));
    assert.deepEqual(f.sent[1], f.sent[0]);
    assert.deepEqual(f.sent[2], f.sent[0]);
    assert.deepEqual(notices, []);
  });
}

test('cache warming after a reload cannot send a signed checkpoint to another endpoint', async t => {
  const proxy = { ...anthropic, baseUrl: 'https://proxy.example' };
  let messages, opts;
  const f = await fixture(t, anthropic, { inspect(context, options) { messages = context; opts = options; } });
  await f.session.compact();
  await f.session.setModel(proxy);
  await f.session.prompt('continue');
  await f.session.reload();
  await f.session.setModel(anthropic); // Pi's warmer compares provider and model ID, not the endpoint.
  await f.runtime.streamSimple(proxy, { messages }, { ...opts, signal: new AbortController().signal }).result();
  assert.equal(f.sent.length, 2);
  assert(!JSON.stringify(f.sent).includes(block.signature));
});

test('cache warming after a reload cannot send the checkpoint of another branch', async t => {
  let messages, opts;
  const f = await fixture(t, codex, { inspect(context, options) { messages = context; opts = options; } });
  const base = f.sm.getLeafId();
  await f.session.compact();
  const other = f.sm.getLeafId();
  f.sm.branch(base);
  await f.session.compact();
  await f.session.prompt('continue');
  await f.session.reload();
  f.sm.branch(other); // /tree can finish while Pi is still authenticating the warm request.
  f.sent.length = 0;
  await f.runtime.streamSimple(codex, { messages }, { ...opts, signal: new AbortController().signal }).result();
  assert.equal(f.sent.length, 1);
  assert(!JSON.stringify(f.sent).includes(item.encrypted_content));
});

for (const during of ['resource loading', 'session_start']) {
  test(`a prompt sent during a reload (${during}) cannot inherit the previous turn’s endpoint`, async t => {
    const proxy = { ...anthropic, baseUrl: 'https://proxy.example' };
    const started = Promise.withResolvers(), ready = Promise.withResolvers();
    const f = await fixture(t, anthropic);
    await f.session.compact();
    await f.session.prompt('continue');
    await f.session.setModel(proxy);
    f.sent.length = 0;
    const pause = async () => { started.resolve(); await ready.promise; };
    const { resourceLoader } = f.session;
    const load = resourceLoader.reload.bind(resourceLoader);
    resourceLoader.reload = async (...args) => {
      if (during === 'resource loading') await pause();
      await load(...args);
      if (during === 'session_start')
        resourceLoader.getExtensions().extensions[0].handlers.get('session_start').unshift(pause);
    };
    // Finish the reload, then switch back, while Pi is preparing the request.
    const stream = f.runtime.streamSimple;
    let switched = false;
    f.runtime.streamSimple = (model, context, opts) => stream(model, context, {
      ...opts,
      onPayload: async (...args) => {
        ready.resolve();
        await reload;
        await f.session.setModel(anthropic);
        switched = true;
        return opts.onPayload(...args);
      },
    });
    const reload = f.session.reload();
    await started.promise;
    await f.session.prompt('sent during the reload');
    assert(switched);
    assert(!JSON.stringify(f.sent).includes(block.signature));
    f.errors.length = 0; // Pi reports hooks of the unloaded extensions as stale.
  });
}

for (const target of [{ ...codex, baseUrl: 'https://proxy.example' }, { ...codex, provider: 'openai', api: 'openai-responses' }]) {
  test(`${target.provider}: a model round trip during preparation cannot replay to the intermediate route`, async t => {
    const notices = [];
    let restored = false;
    const f = await fixture(t, codex, {
      ui: { notify: message => notices.push(message), setWorkingMessage() {} },
      turnStart: () => f.session.setModel(target),
      context: async () => { await f.session.setModel(codex); restored = true; },
    });
    await f.session.compact();
    await f.session.prompt('Switch twice.');
    assert(restored);
    assert.doesNotMatch(JSON.stringify(f.sent), /encrypted-test/);
    assert.equal(f.sent.length + f.handoffs.length, 0);
    assert.match(notices.join(), /Model changed/);
  });
}

test('a turn without a checkpoint may change model in turn_start', async t => {
  const f = await fixture(t, codex, { turnStart: () => f.session.setModel(anthropic) });
  await f.session.prompt('Start.');
  assert.equal(f.sent[0]?.model, anthropic.id);
});

test('switching back during request preparation cannot insert the previous route’s checkpoint', async (t) => {
  const f = await fixture(t, codex, { context: async () => f.session.setModel(codex) });
  await f.session.compact();
  await f.session.setModel({ ...codex, provider: 'openai', api: 'openai-responses' });
  await f.session.prompt('switch during preparation');
  assert.equal(f.sent.length, 0);
  // Pi runs context hooks after choosing the destination. Only the source
  // has been asked for a handoff, before that choice.
  assert.deepEqual(f.handoffs.map(h => route(h.model)), [route(codex)]);
  assert.doesNotMatch(JSON.stringify(f.handoffs[0].request), /switch during preparation/);
});

for (const mode of ['missing metadata', 'empty item', 'missing summary', 'different summary']) {
  test(`an unsafe checkpoint stops before chat or text compaction: ${mode}`, async t => {
    const f = await fixture(t, codex, {
      context: ({ messages }) => mode === 'missing summary'
        ? { messages: messages.filter(m => m.role !== 'compactionSummary') } : undefined,
    });
    const { details, firstKeptEntryId } = await f.session.compact();
    if (mode !== 'missing summary') {
      if (mode === 'empty item') details.window.item.encrypted_content = '';
      const summary = mode === 'different summary' ? 'Unverified text' : deferred;
      f.sm.appendCompaction(summary, firstKeptEntryId, 100, mode === 'missing metadata' ? undefined : details);
    }
    const next = await f.reopen(claude);
    await next.prompt('Do not lose history.');
    if (mode !== 'missing summary') await assert.rejects(next.compact('only files'), /cancelled/i);
    assert.equal(f.sent.length, 0);
    // Only the context filter removes a valid summary after the source handoff.
    assert.equal(f.handoffs.length, Number(mode === 'missing summary'));
    assert.doesNotMatch(JSON.stringify(f.handoffs.map(h => h.request)), /Do not lose history/);
    assert.equal(f.native.length, 1);
  });
}

test('an absent tail boundary stops chat and explains the unavailable checkpoint', async (t) => {
  const notices = [];
  const f = await fixture(t, codex, { ui: { notify: (message, level) => notices.push({ message, level }) } });
  const { details } = await f.session.compact();
  f.sm.appendCompaction(deferred, 'missing-id', 100, details);
  f.sm.appendContextEdit(f.old, null);
  const next = await f.reopen(codex);
  await next.prompt('continue');
  assert.equal(notices.length, 1);
  assert.equal(notices.at(-1).level, 'error');
  assert.match(notices.at(-1).message, /checkpoint unavailable/i);
  assert.equal(f.sent.length + f.handoffs.length, 0);
});

for (const model of [codex, claude]) {
  test(`${model.provider}: archived edits invalidate saved and cached text on replay and subsequent cuts`, async (t) => {
    const notices = [];
    const f = await fixture(t, model, { enabled: false, ui: { setWorkingMessage() {}, notify: message => notices.push(message) } });
    const first = await f.session.compact();
    if (model === codex) assert.match(JSON.stringify(first.details.window.users), /A820/);
    else assert.equal(first.summary, block.content);
    const sm = model === codex ? await cacheHandoff(f) : f.sm;
    sm.appendContextEdit(f.old, null);
    const session = await f.reopen(model);
    await session.prompt('continue');
    session.sessionManager.appendMessage(user('follow-up'));
    session.sessionManager.appendMessage(assistant(model, 'more'.repeat(200)));
    await assert.rejects(session.compact(), /cancelled/i);
    await assert.rejects(session.compact('only files'), /cancelled/i);
    assert.equal(notices.length, 3);
    for (const message of notices) {
      assert.match(message, /branch.*\/tree/i);
      assert.doesNotMatch(message, /restore access/i);
    }
    assert.equal(f.native.length, 1);
    assert.equal(f.handoffs.length, model === codex ? 1 : 0);
    assert.equal(f.sent.length, 0);
  });
}

test('already cancelled compaction makes no model requests', async (t) => {
  const f = await fixture(t, codex);
  f.session.subscribe((e) => {
    if (e.type === 'compaction_start') f.session.abortCompaction();
  });
  await assert.rejects(f.session.compact(), /cancelled/i);
  assert.equal(f.native.length + f.sent.length, 0);
});

test('an ordinary Claude billing diagnostic stays visible and does not swallow a queued correction', async t => {
  const f = await fixture(t, claude, {
    answer(m, _, n) {
      if (n > 1) return assistant(m, 'Corrected.');
      void f.session.steer('Correct the date.');
      return failure(m, billing);
    },
  });
  await f.session.prompt('Start.');
  assert(f.session.messages.some(m => m.errorMessage === billing));
  assert.equal(f.sent.length, 2);
  assert.match(JSON.stringify(f.sent[1]), /Correct the date/);
  assert.equal(f.session.pendingMessageCount, 0);
  assert.equal(f.session.getLastAssistantText(), 'Corrected.');
  assert.equal(f.native.length, 0);
});

for (const change of ['branch', 'edit', 'append']) {
  test(`revalidate at commit after concurrent ${change}`, async (t) => {
    const gate = Promise.withResolvers();
    const started = Promise.withResolvers();
    const { session, sm, old } = await fixture(t, codex, { gate: gate.promise, started });
    const pending = session.compact();
    await started.promise;
    if (change === 'branch') sm.branch(old);
    if (change === 'edit') sm.appendContextEdit(old, null);
    sm.appendMessage(user('Keep this new turn.'));
    gate.resolve();
    if (change === 'append') assert.equal((await pending).summary, deferred);
    else {
      await assert.rejects(pending, /cancelled/i);
      assert.equal(getLatestCompactionEntry(sm.getBranch()), null);
    }
    assert.equal(sm.getBranch().filter(e => e.kind === 'native-compaction').length, change === 'branch' ? 0 : 1);
    assert.match(JSON.stringify(sm.buildSessionContext().messages), /Keep this new turn/);
  });
}

for (const mode of ['standalone', 'threshold', 'reselect']) {
  test(`in-flight native summary survives model selection: ${mode}`, async t => {
    const gate = Promise.withResolvers(), started = Promise.withResolvers();
    const f = await fixture(t, codex, {
      gate: gate.promise, started, compactTurn: 1,
      answer(m, _, n) {
        if (n > 1) return assistant(m, 'Finished.');
        return {
          ...assistant(m, '', mode === 'threshold' ? 9100 : 100), stopReason: 'toolUse',
          content: [{ type: 'toolCall', id: 'tool-1', name: mode === 'threshold' ? 'history' : 'compact', arguments: {} }],
        };
      },
    });
    const prompt = f.session.prompt('Continue through the switch.');
    await started.promise;
    await f.session.setModel(mode === 'reselect' ? codex : anthropic);
    gate.resolve();
    await prompt;
    assert.equal(f.native.length, 1);
    assert.equal(f.sm.getBranch().filter(e => e.type === 'compaction').length, 1);
    assert.equal(getLatestCompactionEntry(f.sm.getBranch()).details.native, route(codex));
    assert.equal(f.sent.length, 2);
    assert.equal(f.handoffs.length, mode === 'reselect' ? 0 : 1);
    if (mode === 'reselect') assert.deepEqual(f.sent[1].input.filter(x => x.type === 'compaction'), [item]);
    else {
      assert.equal(f.sent[1].model, anthropic.id);
      assert.match(JSON.stringify(f.sent[1].messages), /portable handoff/);
      assert.doesNotMatch(JSON.stringify(f.sent[1]), /encrypted-test|native checkpoint/);
    }
    assert.equal(f.session.getLastAssistantText(), 'Finished.');
  });
}

for (const change of ['dispose', 'shutdown', 'abort']) {
  test(`an in-flight native cut is discarded on ${change}`, async t => {
    const gate = Promise.withResolvers();
    const started = Promise.withResolvers();
    const notices = [];
    const f = await fixture(t, codex, { gate: gate.promise, started, ui: { notify: message => notices.push(message) } });
    const pending = f.session.compact();
    await started.promise;
    if (change === 'abort') f.session.abortCompaction();
    if (change === 'dispose') f.session.dispose();
    if (change === 'shutdown') await f.session.extensionRunner.emit({ type: 'session_shutdown', reason: 'reload' });
    assert(f.native[0].signal.aborted);
    gate.resolve();
    await assert.rejects(pending, /cancelled/i);
    assert.deepEqual(notices, []);
    const charges = f.sm.getBranch().filter(e => e.kind === 'native-compaction');
    assert.deepEqual(charges.map(e => e.usage.totalTokens), change === 'abort' ? [100] : []);
    assert.equal(getLatestCompactionEntry(f.sm.getBranch()), null);
    assert.equal(f.sent.length, 0);
  });
}

test('disposing a same-ID SDK peer does not cancel an in-flight native cut', async t => {
  const gate = Promise.withResolvers(), started = Promise.withResolvers();
  const f = await fixture(t, codex, { gate: gate.promise, started });
  const peer = await f.duplicate(codex);
  assert.equal(peer.sessionId, f.session.sessionId);
  const pending = f.session.compact();
  await started.promise;
  peer.dispose();
  const { aborted } = f.native[0].signal;
  gate.resolve();
  const [result] = await Promise.allSettled([pending]);
  assert.equal(aborted, false);
  assert.equal(result.value?.summary, deferred);
});

test('direct calls refresh the same file within a run and revoke it at settlement', async (t) => {
  const f = await fixture(t, codex, {
    enabled: false,
    answer(m, _, n) {
      if (n <= 2)
        return {
          ...assistant(m, ''),
          stopReason: 'toolUse',
          content: [{ type: 'toolCall', id: 'history-' + n, name: 'history', arguments: {} }],
        };
    },
  });
  await f.session.compact();
  const { id, timestamp, tokensBefore } = getLatestCompactionEntry(f.sm.getBranch());
  const reads = [];
  f.session.subscribe((e) => {
    if (e.type === 'tool_execution_end' && e.toolName === 'history' && !e.isError) {
      const { path, count } = JSON.parse(e.result.content[0].text);
      reads.push({ path, count, body: readFileSync(path, 'utf8') });
    }
  });
  await f.session.prompt('recent request');
  assert.equal(reads.length, 2);
  assert.equal(reads[0].path, reads[1].path);
  assert.deepEqual(reads[0].body.trim().split('\n').map(JSON.parse).filter(row => row.role === 'compaction'), [
    { id, timestamp, role: 'compaction', method: 'native', tokensBefore },
  ]);
  assert.match(reads[0].body, /Old evidence A820/);
  assert.match(reads[0].body, /recent request/);
  assert(reads[1].body.startsWith(reads[0].body));
  assert(reads[1].count > reads[0].count);
  assert(!existsSync(reads[1].path));
});

for (const model of [codex, claude, anthropic]) {
  test(`${model.provider}: each native cut announces its own entry once, not on reload or reopen`, async t => {
    const f = await fixture(t, model, { enabled: false });
    const sessionId = f.sm.getSessionId();
    await f.session.compact();
    f.sm.appendMessage(user('Earlier note'));
    f.sm.appendMessage(assistant(model, 'Another answer. '.repeat(24)));
    await f.session.compact();
    const cuts = f.sm.getBranch().filter(e => e.type === 'compaction');
    assert.equal(cuts.length, 2);
    const saved = cuts.map(({ id }) => ({ sessionId, id, state: 'saved' }));
    assert.deepEqual(f.events, saved);
    await f.session.reload();
    await (await f.reopen(model)).prompt('Continue.');
    assert.deepEqual(f.events, saved);
  });
}

test('a handoff is announced once after it is saved, and never after a failure', async t => {
  const options = { handoff: m => ({ ...assistant(m, 'partial'), stopReason: 'length' }) };
  const f = await fixture(t, codex, options);
  await f.session.compact();
  const [{ sessionId, id }] = f.events;
  const next = await f.reopen(claude);
  await next.prompt('Switch.');
  assert.equal(f.events.length, 1);
  delete options.handoff;
  await next.prompt('Try again.');
  await next.prompt('Continue.');
  assert.deepEqual(f.events, [{ sessionId, id, state: 'saved' }, { sessionId, id, state: 'summarized' }]);
  assert(next.sessionManager.getBranch().some(e => e.customType === 'native-compaction:handoff' && e.data.id === id));
});

test('text summaries and cancelled cuts announce no checkpoint', async t => {
  const f = await fixture(t, codex, { enabled: false, invalid: true });
  await f.session.compact();
  assert(getLatestCompactionEntry(f.sm.getBranch()));
  assert.deepEqual(f.events, []);

  const started = Promise.withResolvers(), gate = Promise.withResolvers();
  const g = await fixture(t, codex, { enabled: false, started, gate: gate.promise });
  const cut = assert.rejects(g.session.compact());
  await started.promise;
  g.session.abortCompaction();
  gate.resolve();
  await cut;
  assert.deepEqual(g.events, []);
});

for (const model of [getBuiltinModel('openai', 'gpt-6.3-astra'), getBuiltinModel('openai-codex', 'gpt-6.3-astra'),
  getBuiltinModel('anthropic', 'claude-opus-5-5'), claude]) {
  test(`${model.provider}: native tail keeps consecutive corrections and an image between tool batches`, async t => {
    const wireKey = model.provider === 'anthropic' ? 'offline' : undefined;
    const f = await fixture(t, model, { enabled: false, keepRecentTokens: 2000, wireKey });
    const batch = id => {
      f.sm.appendMessage({ ...assistant(model, ''), stopReason: 'toolUse',
        content: [{ type: 'toolCall', id, name: 'read', arguments: { path: `${id}.css` } }] });
      f.sm.appendMessage({ role: 'toolResult', toolName: 'read', toolCallId: id, isError: false,
        content: text(`${id}-result ` + 'x'.repeat(2000)), timestamp: Date.now() });
    };
    await f.session.prompt('Compare stylesheets.');
    batch('base');
    const image = { type: 'image', mimeType: 'image/png', data: 'c2NyZWVuc2hvdA==' };
    const start = f.sm.appendMessage(user([...text('Match the screenshot.'), image]));
    f.sm.appendMessage(user('Do not edit.'));
    batch('theme');
    f.sm.appendMessage(assistant(model, 'Compared.'));
    const session = await f.reopen(model);
    await session.prompt('Status?');
    const cut = await session.compact();
    assert.equal(cut.firstKeptEntryId, start);
    const prefix = JSON.stringify(f.native[0].request);
    assert.match(prefix, /base.css.*base-result/);
    assert.doesNotMatch(prefix, /Match the screenshot|Do not edit|theme.css/);
    if (wireKey) {
      const warm = f.sent.at(-1), saved = f.native[0].request;
      for (const key of ['tools', 'system']) assert.deepEqual(saved[key], warm[key]);
      // Pi moves the cache marker to the new last result and appends the active effort.
      assert.deepEqual(saved.messages.at(-1), warm.messages.at(-1));
      const messages = structuredClone(saved.messages.slice(0, -1));
      assert.equal(messages.at(-1).content[0].cache_control.type, 'ephemeral');
      delete messages.at(-1).content[0].cache_control;
      assert.deepEqual(messages, warm.messages.slice(0, messages.length));
    }
    await session.prompt('Continue.');
    const replay = JSON.stringify(f.sent.at(-1));
    assert.match(replay, /Match the screenshot.*c2NyZWVuc2hvdA==.*Do not edit.*theme.css.*theme-result/);
    assert.doesNotMatch(replay, /base-result/);
    if (model.api.endsWith('responses')) {
      await session.setModel(claude);
      await session.prompt('Switch.');
      assert.match(JSON.stringify(f.sent.at(-1)), /portable handoff.*Match the screenshot.*c2NyZWVuc2hvdA==.*Do not edit/);
    }
  });
}

test('native tail accepts an exact fit but leaves an oversized user message in the prefix', async t => {
  for (const extra of ['', 'x']) {
    const f = await fixture(t, claude, { enabled: false, keepRecentTokens: 40 });
    f.sm.appendMessage(user('Older prompt.'));
    const prompt = f.sm.appendMessage(user('x'.repeat(120) + extra));
    const reply = f.sm.appendMessage(assistant(claude, 'y'.repeat(40)));
    const cut = await f.session.compact();
    assert.equal(f.native.length, 1);
    assert.equal(cut.firstKeptEntryId, extra ? reply : prompt);
  }
});

test('native tail cannot start at a user entry between parallel tool results', async t => {
  const f = await fixture(t, claude, { enabled: false });
  f.sm.appendMessage({ ...assistant(claude, ''), stopReason: 'toolUse',
    content: ['a', 'b'].map(id => ({ type: 'toolCall', id, name: 'read', arguments: { path: id } })) });
  const result = (toolCallId, data) => f.sm.appendMessage({ role: 'toolResult', toolName: 'read', toolCallId,
    content: text(data), isError: false, timestamp: Date.now() });
  result('a', 'a'.repeat(200));
  f.sm.appendMessage(user('Interleaved.'));
  result('b', 'Second result.');
  const start = f.sm.appendMessage(user('Last instruction.'));
  f.sm.appendMessage(assistant(claude, 'Done.'));
  const cut = await f.session.compact();
  assert.equal(cut.firstKeptEntryId, start);
  assert.match(JSON.stringify(f.native[0].request), /Interleaved.*Second result/);
});

for (const model of [codex, getBuiltinModel('anthropic', 'claude-opus-5-5'), claude]) {
  test(`${model.provider}: native cut at an exact fit or a system update respects the provider's final role`, async t => {
    const wireKey = model.provider === 'anthropic' ? 'offline' : undefined;
    for (const shape of ['exact', 'patch', 'large reply']) {
      const f = await fixture(t, model, { enabled: false, keepRecentTokens: 40, wireKey });
      const sm = f.sm;
      sm.resetLeaf();
      sm.appendMessage(user('Earlier task.'));
      const earlier = sm.appendMessage(assistant(model, shape === 'large reply' ? 'x'.repeat(160) : 'Done.'));
      if (shape !== 'exact') {
        sm.appendMessage({ role: 'system', content: '', sections: { project: 'New policy. '.repeat(20) }, timestamp: Date.now() });
        sm.appendCustomEntry('metadata', {});
      }
      const first = sm.appendMessage(user(shape === 'exact' ? 'a'.repeat(100) : 'Change font.'));
      const second = sm.appendMessage(user('Report only.'));
      sm.appendMessage(assistant(model, 'y'.repeat(48)));
      const cut = await f.session.compact();
      // A Claude prefix must end on input. Keep the prior short reply if it
      // fits, but don't add another 40 tokens to an already full tail.
      assert.equal(cut.firstKeptEntryId, model === codex ? first : shape === 'patch' ? earlier : second, shape);
      assert.equal(f.native.length, 1);
      const { request } = f.native[0];
      if (wireKey) assert.equal(request.messages.findLast(m => m.role !== 'system').role, 'user');
      assert.doesNotMatch(JSON.stringify(request), /Report only/);
    }
  });
}

test('a Session reading already closes the Claude prefix before an exact-fit user message', async t => {
  const f = await fixture(t, claude, { enabled: false, compactTurn: 1 });
  await f.session.prompt('Start.');
  const first = f.sm.appendMessage(user('a'.repeat(120)));
  f.sm.appendMessage(assistant(claude, 'y'.repeat(40)));
  const cut = await f.session.compact();
  assert.equal(cut.firstKeptEntryId, first);
  assert.match(f.native[0].request.frames.at(-1).message.content[0].text, /^\[Pi\] ctx /);
});

test('Computer releases held input before the native summary even when Checkpoints loads first', { timeout: 10000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'cut-'));
  const path = join(dir, 'socket');
  const old = process.env.BITTER_COMPUTER_SOCKET;
  process.env.BITTER_COMPUTER_SOCKET = path;
  const peer = createServer(socket => createInterface({ input: socket }).once('line', data => {
    const { id, method } = JSON.parse(data);
    assert.equal(method, 'input');
    socket.write(JSON.stringify({ id, result: { submitted: 1 } }) + '\n');
  }));
  const sockets = [], clients = channel('net.client.socket');
  const track = ({ socket }) => sockets.push(socket);
  clients.subscribe(track);
  t.after(async () => {
    clients.unsubscribe(track);
    peer.close();
    if (old === undefined) delete process.env.BITTER_COMPUTER_SOCKET;
    else process.env.BITTER_COMPUTER_SOCKET = old;
    await rm(dir, { recursive: true, force: true });
  });
  await once(peer.listen(path), 'listening');
  const gate = Promise.withResolvers(), started = Promise.withResolvers();
  const f = await fixture(t, codex, {
    gate: gate.promise, started, computer: true,
    answer(m, _, n) {
      if (n > 1) return assistant(m, 'Finished.');
      const params = { events: [{ type: 'key', keycode: 29, down: true }] };
      return { ...assistant(m, '', 9100), stopReason: 'toolUse',
        content: [{ type: 'toolCall', id: 'key', name: 'computer', arguments: { method: 'input', params } }] };
    },
  });
  const prompt = f.session.prompt('Continue.');
  await started.promise;
  const closed = sockets.map(s => s.destroyed);
  gate.resolve();
  await prompt;
  assert.equal(f.sm.getBranch().find(e => e.message?.toolCallId === 'key').message.isError, false);
  assert.deepEqual(closed, [true]);
});
