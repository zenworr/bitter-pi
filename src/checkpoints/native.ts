import {
  calculateCost,
  contentText,
  type Api,
  type AssistantMessage,
  type Message,
  type Model,
  type SimpleStreamOptions,
} from '@earendil-works/pi-ai';
import {
  convertToLlm,
  DEFAULT_COMPACTION_SETTINGS,
  sessionEntryToContextMessages,
  type CompactionEntry,
  type ContextWithSystemEvent,
  type ExtensionAPI,
  type ExtensionContext,
} from '@earendil-works/pi-coding-agent';

type Block = {
  type: 'compaction';
  content: string | null;
  encrypted_content?: string | null;
  signature?: string | null;
  tool_changes?: { type: string; tool?: { name?: string; server_name?: string } }[] | null;
};
type Item = { type: 'compaction'; encrypted_content: string };
type User = { role: 'user'; content: { type: string; text?: string }[] };
type Input = (User | Item | { role?: string; type?: string })[];
type Details = { native: string; window: { block: Block } | { item: Item; users: User[] } };
type Turn = { content: { type: string; text?: string }[] };
type Request = {
  model?: string;
  api?: string;
  frames?: { message: Turn }[];
  messages?: Turn[];
  betas?: string[];
  input?: Input;
};
type Iteration = {
  type?: string;
  input_tokens: number;
  output_tokens: number;
  cache_read_input_tokens?: number;
  cache_creation_input_tokens?: number;
  cache_creation?: { ephemeral_1h_input_tokens?: number };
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
  if (model.provider === 'anthropic' && model.api === 'anthropic-messages') return model;
}

// Pi’s summary is a marker; the encrypted checkpoint lives in entry.details.
export const deferred = 'Earlier history is in a native checkpoint.';

// Derive Pi's exact wire text once per checkpoint, not once per request.
export function checkpoint(entry: CompactionEntry) {
  const saved = entry.details as Details | undefined;
  if (typeof saved?.native !== 'string' || !saved.window || typeof saved.window !== 'object') return null;
  let disabled = false;
  if ('item' in saved.window) {
    const { item, users } = saved.window;
    if ('block' in saved.window || entry.summary !== deferred) return null;
    disabled = item?.type !== 'compaction' || !Array.isArray(users) ||
      typeof item.encrypted_content !== 'string' || !item.encrypted_content.trim();
  } else {
    const { block } = saved.window;
    if (block?.type !== 'compaction' || !readable(entry.summary) || block.content !== entry.summary) return null;
    disabled = typeof block.signature !== 'string' || !block.signature.trim();
  }
  const summary = convertToLlm(sessionEntryToContextMessages(entry)).at(-1);
  if (summary?.role !== 'user') return null;
  return { ...saved, id: entry.id, text: contentText(summary.content), summary: entry.summary, disabled };
}

function addCompactionBeta(body: Request) {
  body.betas = [...new Set(body.betas).add('compact-2026-09-04')];
}

function isUser(item: object): item is User {
  return 'role' in item && item.role === 'user';
}

// Signed changes must be replayed verbatim. Keep Pi's text if the current
// loadout cannot substantiate the references, removals or inline definitions.
function compatible(pi: ExtensionAPI, block: Block) {
  if (!block.tool_changes?.length) return true;
  const active = new Set(pi.getActiveTools());
  return block.tool_changes.every(({ type, tool }) =>
    type === 'tool_addition' && tool?.name && (!tool.server_name || tool.server_name === 'pi') &&
    active.has(tool.name.replace(/^mcp__pi__/, '')));
}

export function readable(text: unknown): text is string {
  return typeof text === 'string' && !!text.trim() && text.trim() !== deferred;
}

// Only attribute a provider validation error to a checkpoint actually sent.
export function rejected(message: AssistantMessage, saved: Details) {
  if (message.stopReason !== 'error' || message.rawStopReason === 'compaction' || message.content.length) return false;
  const [provider, api, , model] = JSON.parse(saved.native);
  if (message.provider !== provider || message.api !== api || message.model !== model) return false;
  const error = message.errorMessage ?? '';
  if ('item' in saved.window) return /\binvalid_encrypted_content\b|encrypted content.{0,80}could not be verified/i.test(error);
  return /tool_changes\b.*tool_reference_unresolved|\bcompaction\b/i.test(error);
}

// Match Pi's summary, not a user message another extension may have prepended.
export function restore(pi: ExtensionAPI, payload: unknown, model: Model<Api>, saved: ReturnType<typeof checkpoint>) {
  if (!saved || saved.disabled || saved.native !== route(model)) return;
  if (!payload || typeof payload !== 'object') return 'item' in saved.window ? false : undefined;
  const body = payload as Request;
  const { frames, messages, api, input, model: target } = body;
  if (target !== undefined && target !== model.id) return 'item' in saved.window ? false : undefined;
  const { window, text } = saved;
  if ('block' in window) {
    const content = (api === model.api ? frames?.[0]?.message : messages?.[0])?.content;
    if (content?.[0]?.text !== text || !compatible(pi, window.block)) return;
    content[0] = window.block;
    if (messages) addCompactionBeta(body);
    return saved;
  }
  // Earlier hooks may replace the wire payload. Pi logs hook exceptions and
  // continues, so an unverified position must explicitly stop encrypted replay.
  if (!Array.isArray(input)) return false;
  try {
    const i = input.findIndex((u) => isUser(u) && u.content.length === 1 && u.content[0].text === text);
    if (i < 0) return false;
    // A verification failure could instead refer to retained encrypted reasoning.
    const ambiguous = input.some((item) => 'encrypted_content' in item && item.encrypted_content);
    input.splice(i, 1, ...window.users, window.item);
    return ambiguous ? undefined : saved;
  } catch {
    return false; // Malformed input items or a read-only array.
  }
}

type Messages = ContextWithSystemEvent['messages'];

// Direct registry requests bypass Pi's image filter.
function withoutImages(message: Messages[number]): Messages[number] {
  if (message.role !== 'user' && message.role !== 'toolResult' && message.role !== 'custom') return message;
  if (typeof message.content === 'string') return message;
  if (!message.content.some((c) => c.type === 'image')) return message;
  const content = message.content.map((c) =>
    c.type === 'image' ? { type: 'text' as const, text: 'Image reading is disabled.' } : c,
  );
  return { ...message, content };
}

// Pi also sends summaries, notices and mail as user messages on the wire.
// Walk the unconverted prefix first, then the previous window, newest first.
function recentUsers(messages: Messages, previous: User[], budget: number) {
  const users: User[] = [];
  function keep(user: User) {
    budget -= Math.ceil(user.content.reduce((n, p) => n + (p.text?.length ?? 0), 0) / 4);
    if (budget < 0) return false;
    users.push(user);
    return true;
  }
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m.role !== 'user') continue;
    const parts = typeof m.content === 'string' ? [{ type: 'text' as const, text: m.content }] : m.content;
    if (!parts.every(p => p.type === 'text')) return users.reverse();
    const content = parts.map(p => ({ type: 'input_text', text: p.text.toWellFormed() }));
    if (content.length && !keep({ role: 'user', content })) return users.reverse();
  }
  for (let i = previous.length - 1; i >= 0; i--) {
    if (!keep(previous[i])) break;
  }
  return users.reverse();
}

const handoffPrompt =
  'Write a concise handoff so another agent can continue without the original conversation. Preserve exact details, what is uncertain, and what the user still expects. Do not execute tasks.';

async function request(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  model: Model<Api>,
  messages: Message[],
  options: SimpleStreamOptions,
) {
  options.signal?.throwIfAborted();
  const expected = route(model);
  let finalUsage: Partial<Iteration> | undefined;
  let iterations: Iteration[] | undefined;
  const stream = ctx.modelRegistry.streamSimple(
    model,
    { messages },
    {
      transport: 'sse',
      maxRetries: 0,
      disableContinuation: true,
      ...options,
      onPayload(payload, target) {
        options.signal?.throwIfAborted();
        const wireModel = (payload as Request).model;
        if (route(target) !== expected || (wireModel !== undefined && wireModel !== model.id))
          throw new Error('Checkpoint route changed');
        return options.onPayload?.(payload, target);
      },
      onProviderStreamEvent(data, target) {
        const { type, usage } = data as { type: string; usage?: Partial<Iteration> & { iterations?: Iteration[] } };
        if (type === 'message_delta' && usage) {
          finalUsage = usage;
          iterations = usage.iterations ?? iterations;
        }
        return options.onProviderStreamEvent?.(data, target);
      },
    },
  );
  const result = await stream.result();
  options.signal?.throwIfAborted();
  const { usage, provider } = result;
  const id = result.responseModel ?? result.model;
  // Pi 1.10 stops processing the compaction message_delta at its unknown stop
  // reason, before applying cumulative counts. Omitted fields keep their start values.
  const final = provider === 'anthropic' && result.rawStopReason === 'compaction' ? finalUsage : undefined;
  if (final) {
    usage.input = final.input_tokens ?? usage.input;
    usage.output = final.output_tokens ?? usage.output;
    usage.cacheRead = final.cache_read_input_tokens ?? usage.cacheRead;
    usage.cacheWrite = final.cache_creation_input_tokens ?? usage.cacheWrite;
    usage.cacheWrite1h = final.cache_creation?.ephemeral_1h_input_tokens ?? usage.cacheWrite1h;
  }
  // Direct Anthropic excludes compaction iterations from the message totals.
  // Claude Code already includes them. Zero totals use the full iteration list.
  if (usage.input || usage.output || usage.cacheRead || usage.cacheWrite)
    iterations = provider === 'anthropic' ? iterations?.filter(step => step.type === 'compaction') : undefined;
  if (final || iterations?.length) {
    for (const step of iterations ?? []) {
      usage.input += step.input_tokens;
      usage.output += step.output_tokens;
      usage.cacheRead += step.cache_read_input_tokens ?? 0;
      usage.cacheWrite += step.cache_creation_input_tokens ?? 0;
      usage.cacheWrite1h = (usage.cacheWrite1h ?? 0) + (step.cache_creation?.ephemeral_1h_input_tokens ?? 0);
    }
    usage.totalTokens = usage.input + usage.output + usage.cacheRead + usage.cacheWrite;
    // Match Pi’s billing model when Anthropic routed the call to a different responder.
    const cost = id !== model.id && model.compat && 'allowedFallbackModels' in model.compat &&
      model.compat.allowedFallbackModels?.find(m => m.provider === provider && m.model === id)?.cost;
    calculateCost(cost ? { ...model, id, cost } : model, usage);
  }
  if (usage.totalTokens) pi.appendUsage({ kind: 'native-compaction', provider, model: id, usage });
  if (provider !== model.provider || result.api !== model.api || result.model !== model.id || id !== model.id || route(model) !== expected)
    throw new Error('Checkpoint route changed');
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
  if (!model) return;
  if (route(model) !== native || !('item' in window)) throw new Error('Original route changed');
  if (!ctx.modelRegistry.hasConfiguredAuth(model)) return;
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
  if (rejected(result, { native, window })) return { rejected: result.errorMessage };
  const summary = contentText(result.content, '').trim();
  if (result.stopReason !== 'stop' || !readable(summary) || result.content.some((c) => c.type === 'toolCall'))
    throw new Error(result.errorMessage || 'Incomplete handoff');
  return summary;
}

export async function compact(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  model: Model<Api>,
  messages: Messages,
  previous: ReturnType<typeof checkpoint>,
  keep: number,
  signal: AbortSignal,
) {
  let item: Item | undefined;
  let block: Block | undefined;
  let blockIndex: number | undefined;
  let inserted: ReturnType<typeof restore> = undefined;
  const prefix = pi.getSettings().images?.blockImages ? messages.map(withoutImages) : messages;
  const earlier = previous && 'item' in previous.window ? previous.window.users : [];
  // Allow one extra tail of prompts across cuts without inflating the default replay budget.
  const allowance = Math.min(2 * keep, DEFAULT_COMPACTION_SETTINGS.keepRecentTokens, Math.floor(model.contextWindow / 10));
  const users = keep > 0 && (model.provider === 'openai' || model.provider === 'openai-codex')
    ? recentUsers(prefix, earlier, Math.max(keep, allowance)) : [];
  const result = await request(pi, ctx, model, convertToLlm(prefix), {
    signal,
    reasoning: ctx.thinkingLevel === 'off' ? undefined : ctx.thinkingLevel,
    sessionId: ctx.sessionManager.getSessionId(),
    onPayload(payload) {
      const body = payload as Request;
      inserted = restore(pi, payload, model, previous);
      if (inserted === false) throw new Error('Missing checkpoint position');
      if (body.messages) addCompactionBeta(body);
      if (body.frames || body.messages) return { ...body, compaction: { type: 'summarize' } };
      if (!body.input) throw new Error('Missing Responses input');
      return { ...body, input: [...body.input, { type: 'compaction_trigger' }] };
    },
    onProviderStreamEvent(data) {
      const { type, response, index, content_block, delta } = data as {
        type: string;
        response?: { status: string; output?: Item[] };
        index?: number;
        content_block?: Block;
        delta?: { type: string; content: string | null; encrypted_content?: string | null };
      };
      if (type === 'content_block_start' && content_block?.type === 'compaction') {
        block = content_block;
        blockIndex = model.provider === 'anthropic' ? index : undefined;
      }
      if (block && blockIndex !== undefined && index === blockIndex) {
        if (type === 'content_block_delta' && delta?.type === 'compaction_delta') {
          // The delta carries the final value, not a fragment. Keep the start's signed metadata.
          block = { ...block, content: delta.content };
          if ('encrypted_content' in delta) block.encrypted_content = delta.encrypted_content;
        }
        if (type === 'content_block_stop') blockIndex = undefined;
      }
      if (type !== 'response.completed' && type !== 'response.done') return;
      if (response?.status === 'completed' && response.output?.length === 1) item = response.output[0];
    },
  });
  if (billingStop(result)) {
    ctx.abort(); // Cancelling only the compaction still allows the active tool loop to continue.
    ctx.ui.notify(result.errorMessage!, 'error');
    return { cancel: true as const };
  }
  if (inserted && rejected(result, inserted)) return { rejected: true as const };
  const native = route(model);
  // Pi 1.10 reports Anthropic's compaction stop reason as an error.
  if (result.rawStopReason === 'compaction') {
    const diagnostic = result.diagnostics?.find((d) => d.type === 'claude-code.compaction');
    block ??= diagnostic?.details?.block as Block | undefined;
    if (block?.type !== 'compaction' || !block.signature || !readable(block.content)) return;
    return { summary: block.content, details: { native, window: { block } } };
  }
  if (result.stopReason !== 'stop' || item?.type !== 'compaction' || !item.encrypted_content?.trim()) return;

  return { summary: deferred, details: { native, window: { users, item } } };
}
