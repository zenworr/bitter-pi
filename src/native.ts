import {
  contentText,
  type Api,
  type AssistantMessage,
  type Message,
  type Model,
  type SimpleStreamOptions,
} from '@earendil-works/pi-ai';
import {
  convertToLlm,
  sessionEntryToContextMessages,
  type CompactionEntry,
  type ExtensionAPI,
  type ExtensionContext,
} from '@earendil-works/pi-coding-agent';

type Block = { type: 'compaction'; content: string; signature: string };
type Item = { type: 'compaction'; encrypted_content: string };
type User = { role: 'user'; content: { type: string; text?: string }[] };
type Input = (User | Item | { role?: string; type?: string })[];
type Details = { native: string; window: { block: Block } | { item: Item; users: User[] } };
type Request = {
  model?: string;
  api?: string;
  frames?: { message: { content: { type: string; text?: string }[] } }[];
  input?: Input;
};

export function route({ provider, api, baseUrl, id }: Model<Api>) {
  return JSON.stringify([provider, api, baseUrl, id]);
}

export function billingStop(message: AssistantMessage) {
  return message.provider === 'claude-code' && message.errorMessage?.includes('Claude Code billing:');
}

export function nativeModel({ model, modelRegistry }: ExtensionContext) {
  if (!model) return;
  if (model.provider === 'claude-code' && model.api === 'claude-code-stream-json') {
    const provider = modelRegistry.getRegisteredNativeProvider(model.provider);
    if (provider && 'supportsSignedCompaction' in provider && provider.supportsSignedCompaction === true)
      return model;
  }
  if (model.provider === 'openai-codex' && model.api === 'openai-codex-responses') return model;
  if (model.provider === 'openai' && model.api === 'openai-responses') return model;
}

// Raw transcript readers need an honest fallback until a model needs the handoff.
export const deferred = 'Earlier history is in a native checkpoint. Use recall to recover specific messages.';

// Derive Pi's exact wire text once per checkpoint, not once per request.
export function checkpoint(entry: CompactionEntry) {
  const saved = entry.details as Details | undefined;
  if (!saved?.native) return null;
  const summary = convertToLlm(sessionEntryToContextMessages(entry)).at(-1);
  if (summary?.role !== 'user') return null;
  if ('block' in saved.window && saved.window.block.content !== entry.summary) return null;
  return { ...saved, id: entry.id, text: contentText(summary.content), summary: entry.summary };
}

function isUser(item: object): item is User {
  return 'role' in item && item.role === 'user';
}

// Match Pi's summary, not a user message another extension may have prepended.
export function restore(payload: unknown, model: Model<Api>, saved: ReturnType<typeof checkpoint>) {
  if (!saved || saved.native !== route(model)) return;
  const { frames, api, input, model: target } = payload as Request;
  if (target !== undefined && target !== model.id) return;
  const { window, text } = saved;
  if ('block' in window) {
    const content = frames?.[0]?.message.content;
    if (api === model.api && content?.[0]?.text === text) content[0] = window.block;
  } else if (input) {
    const i = input.findIndex((u) => isUser(u) && u.content.length === 1 && u.content[0].text === text);
    if (i >= 0) input.splice(i, 1, ...window.users, window.item);
  }
}

// Direct registry requests bypass Pi's image filter.
function withoutImages(message: Message): Message {
  if ((message.role !== 'user' && message.role !== 'toolResult') || typeof message.content === 'string')
    return message;
  if (!message.content.some((c) => c.type === 'image')) return message;
  const content = message.content.map((c) =>
    c.type === 'image' ? { type: 'text' as const, text: 'Image reading is disabled.' } : c,
  );
  return { ...message, content };
}

// Walk only as far as the retention budget allows, including on repeated cuts.
function recentUsers(input: Input, budget: number) {
  const users: User[] = [];
  for (let i = input.length - 1; i >= 0; i--) {
    const user = input[i];
    if (!isUser(user)) continue;
    if (user.content.some((p) => p.type !== 'input_text')) break;
    budget -= Math.ceil(user.content.reduce((n, p) => n + (p.text?.length ?? 0), 0) / 4);
    if (budget < 0) break;
    users.push(user);
  }
  return users.reverse();
}

const handoffPrompt =
  'Write a concise handoff to continue this session. Preserve requests, constraints, decisions, files, progress and remaining work. Quote exact identifiers with their sources, including unverified reports. Do not execute tasks.';

async function request(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  model: Model<Api>,
  messages: Message[],
  options: SimpleStreamOptions,
) {
  options.signal?.throwIfAborted();
  const stream = ctx.modelRegistry.streamSimple(
    model,
    { messages },
    {
      transport: 'sse',
      maxRetries: 0,
      ...options,
      onPayload(payload, target) {
        const wireModel = (payload as Request).model;
        if (route(target) !== route(model) || (wireModel !== undefined && wireModel !== model.id))
          throw new Error('Checkpoint route changed');
        return options.onPayload?.(payload, target);
      },
    },
  );
  const result = await stream.result();
  options.signal?.throwIfAborted();
  const { usage, provider, model: id } = result;
  if (usage.totalTokens) pi.appendUsage({ kind: 'native-compaction', provider, model: id, usage });
  return result;
}

// Only the original route receives the checkpoint, never the new turn or the retained tail.
export async function handoff(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  { native, window }: NonNullable<ReturnType<typeof checkpoint>>,
  signal?: AbortSignal,
) {
  const [provider, , , id] = JSON.parse(native);
  if (provider !== 'openai-codex' && provider !== 'openai') throw new Error('Unknown checkpoint provider');
  const model = ctx.modelRegistry.find(provider, id);
  if (!model || route(model) !== native || !('item' in window)) throw new Error('Original model unavailable');
  const result = await request(
    pi,
    ctx,
    model,
    [{ role: 'user', timestamp: Date.now(), content: handoffPrompt }],
    {
      signal,
      reasoning: 'low',
      onPayload(payload) {
        const body = payload as Request;
        if (!body.input) throw new Error('Missing Responses input');
        return { ...body, input: [...window.users, window.item, ...body.input] };
      },
    },
  );
  const summary = contentText(result.content, '').trim();
  if (result.stopReason !== 'stop' || !summary) throw new Error('Incomplete handoff');
  return summary;
}

export async function compact(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  model: Model<Api>,
  messages: Message[],
  previous: ReturnType<typeof checkpoint>,
  keep: number,
  signal: AbortSignal,
) {
  let item: Item | undefined;
  let users: User[] = [];
  const prefix = pi.getSettings().images?.blockImages ? messages.map(withoutImages) : messages;
  const result = await request(pi, ctx, model, prefix, {
    signal,
    reasoning: ctx.thinkingLevel === 'off' ? undefined : ctx.thinkingLevel,
    sessionId: ctx.sessionManager.getSessionId(),
    onPayload(payload) {
      restore(payload, model, previous);
      const body = payload as Request;
      if (body.frames) return { ...body, compaction: { type: 'summarize' } };
      if (!body.input) throw new Error('Missing Responses input');
      users = recentUsers(body.input, keep);
      return { ...body, input: [...body.input, { type: 'compaction_trigger' }] };
    },
    onProviderStreamEvent(data) {
      const { type, response } = data as { type: string; response?: { status: string; output?: Item[] } };
      if (type !== 'response.completed' && type !== 'response.done') return;
      if (response?.status === 'completed' && response.output?.length === 1) item = response.output[0];
    },
  });
  if (billingStop(result)) {
    ctx.abort(); // Cancelling only the compaction still allows the active tool loop to continue.
    ctx.ui.notify(result.errorMessage!, 'error');
    return { cancel: true as const };
  }
  if (result.stopReason !== 'stop') return;
  const native = route(model);
  if (model.provider === 'claude-code') {
    const diagnostic = result.diagnostics?.find((d) => d.type === 'claude-code.compaction');
    const block = diagnostic?.details?.block as Block | undefined;
    if (
      result.rawStopReason !== 'compaction' ||
      block?.type !== 'compaction' ||
      !block.signature ||
      !block.content.trim()
    )
      return;
    return { summary: block.content, details: { native, window: { block } } };
  }
  if (item?.type !== 'compaction' || !item.encrypted_content) return;

  return { summary: deferred, details: { native, window: { users, item } } };
}
