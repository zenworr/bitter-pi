import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  fauxAssistantMessage, fauxProvider, fauxToolCall, getCurrentSystemPrompt, getCurrentTools,
  type AssistantMessage, type Context, type FauxContentBlock, type SimpleStreamOptions,
} from '@earendil-works/pi-ai';
import {
  createAgentSession, createCodemodeExtension, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager,
  type AgentSession, type EventBus,
} from '@earendil-works/pi-coding-agent';
import { onTestFinished, vi } from 'vitest';

vi.setConfig({ testTimeout: 45_000 });

const extension = fileURLToPath(new URL('../../../extensions/agents.ts', import.meta.url));

// Use the registered SDK tool, including its real context, without adding a parent model turn.
export async function execute(parent: AgentSession, name: string, args: object = {}, signal?: AbortSignal) {
  const result = await parent.getToolDefinition(name)!.execute('test', args, signal, undefined,
    parent.extensionRunner.createToolContext('test', signal));
  return result.structuredContent;
}

export { listing } from '../../shared/listing.mjs';

// A restart reuses the project and Pi home but not the session, loader or model runtime.
export function project(settings: Record<string, unknown> = {}) {
  const root = mkdtempSync(join(tmpdir(), 'agents-sdk-'));
  onTestFinished(() => rm(root, { recursive: true, force: true, maxRetries: 10 }));
  const cwd = join(root, 'project');
  const agentDir = join(root, 'home');
  const sessionDir = join(root, 'sessions');
  for (const dir of [join(cwd, '.pi'), agentDir, sessionDir]) mkdirSync(dir, { recursive: true });
  writeFileSync(join(cwd, '.pi', 'subagents.json'), JSON.stringify(settings));
  function profile(name: string, fields = '', body = `${name} agent`, source = '.pi') {
    const dir = join(cwd, source, 'agents');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, `${name}.md`), `---\ndescription: ${name}\n${fields}\n---\n${body}\n`);
  }
  // Pi discovers these only in the child's isolated home. The parent loads explicit paths below.
  function extensions(...paths: string[]) {
    writeFileSync(join(agentDir, 'settings.json'), JSON.stringify({ extensions: paths }));
  }
  return { cwd, agentDir, sessionDir, profile, extensions };
}

export function agentCall(args: Parameters<typeof fauxToolCall>[1] & { prompt: string; description: string }) {
  return fauxToolCall('agent_run', args.resume ? args : { subagent_type: 'general-purpose', ...args });
}

export function isSubagentContext(ctx: Context) {
  return getCurrentSystemPrompt(ctx.messages).includes('<active_agent name=');
}

export function firstUserText(ctx: Context) {
  const content = ctx.messages.find(message => message.role === 'user')?.content;
  if (typeof content === 'string') return content;
  return content?.map(block => block.type === 'text' ? block.text : '').join('') ?? '';
}

export function tools(ctx: Context) {
  return getCurrentTools(ctx.messages).map(tool => tool.name);
}

export function toolResults(ctx: Context | AgentSession, name = 'agent_run'): string[] {
  return ctx.messages.flatMap(message => message.role === 'toolResult' && message.toolName === name
    ? [message.content.map(block => block.type === 'text' ? block.text : '').join('')]
    : []);
}

export function receiptId(receipt: string): string {
  const { id } = JSON.parse(receipt);
  if (!id) throw new Error(`Missing agent ID in: ${receipt}`);
  return id;
}

export function poll(receipt: string) {
  return fauxToolCall('wait', { completionOf: receiptId(receipt) });
}

export function relay(ctx: Context, launch: ReturnType<typeof agentCall>) {
  const [receipt] = toolResults(ctx);
  return receipt ? toolResults(ctx, 'wait')[0] ?? poll(receipt) : launch;
}

export async function collect(parent: AgentSession, id: string, timeout_ms?: number) {
  const reply = await execute(parent, 'wait', { completionOf: id, timeout_ms }) as { results: any[] };
  return reply.results[0];
}

export async function start(parent: AgentSession, args: object) {
  return await execute(parent, 'agent_run', { notify: false, ...args }) as {id: string; invocation: number};
}

export async function runAgent(parent: AgentSession, args: object) {
  return collect(parent, (await start(parent, args)).id);
}

type Reply = string | FauxContentBlock | FauxContentBlock[] | AssistantMessage;
export type Responder = (ctx: Context, options?: SimpleStreamOptions) => Reply | Promise<Reply>;

// The parent can only relay a marker if it actually appeared in the tool result.
export function delegate(call: ReturnType<typeof agentCall>, child: Responder): Responder {
  return (ctx, options) => isSubagentContext(ctx) ? child(ctx, options) : relay(ctx, call);
}

interface RunOptions {
  workspace?: ReturnType<typeof project>;
  prompt?: string;
  respond?: Responder;
  sessionManager?: SessionManager;
  eventBus?: EventBus;
  codemode?: boolean;
  extensionPaths?: string[];
  duringTurn?: (parent: AgentSession, shutdown: () => Promise<void>) => Promise<void>;
  timeoutMs?: number;
}

export async function runPrintMode(options: RunOptions) {
  const { respond, prompt = 'Delegate the work.', timeoutMs = 30_000 } = options;
  if (!respond) throw new Error('Provide a scripted responder');
  const { cwd, agentDir, sessionDir } = options.workspace ?? project();
  const previous = process.cwd();
  let parent: AgentSession | undefined;
  let closed = false;
  let disposed = false;
  async function shutdown() {
    if (closed) return;
    closed = true;
    await parent?.extensionRunner.emit({ type: 'session_shutdown', reason: 'quit' });
  }
  async function dispose() {
    if (disposed) return;
    disposed = true;
    try {
      await shutdown();
    } finally {
      parent?.dispose();
      process.chdir(previous);
      vi.unstubAllEnvs();
    }
  }
  onTestFinished(dispose);
  let timer: NodeJS.Timeout | undefined;
  try {
    process.chdir(cwd);
    vi.stubEnv('HOME', agentDir).stubEnv('PI_CODING_AGENT_DIR', agentDir)
      .stubEnv('PI_CODING_AGENT_SESSION_DIR', sessionDir).stubEnv('PI_OFFLINE', '1');
    const models = [{ id: 'faux-1', contextWindow: 200_000, reasoning: false }];
    if (options.codemode) models.push({ id: 'creator', contextWindow: 200_000, reasoning: true });
    const faux = fauxProvider({ models });
    // All sessions share a provider. Route each request by its own transcript, not FIFO order.
    faux.setResponses(Array.from({ length: 32 }, () => async (ctx, request) => {
      const reply = await respond(ctx, request);
      if (typeof reply === 'object' && 'role' in reply) return reply;
      const blocks = Array.isArray(reply) ? reply : [reply];
      const callsTool = blocks.some(block => typeof block !== 'string' && block.type === 'toolCall');
      return fauxAssistantMessage(reply, { stopReason: callsTool ? 'toolUse' : 'stop' });
    }));
    const modelRuntime = await ModelRuntime.create({ refreshOnCreate: false, modelsPath: null });
    modelRuntime.registerNativeProvider(faux.provider);
    await modelRuntime.setRuntimeApiKey('faux', 'test');
    if (options.codemode) await modelRuntime.refresh({ allowNetwork: false });
    const resourceLoader = new DefaultResourceLoader({
      cwd, agentDir, eventBus: options.eventBus, noExtensions: true,
      extensionFactories: options.codemode ? [createCodemodeExtension()] : [],
      additionalExtensionPaths: [extension, ...(options.extensionPaths ?? [])],
      systemPromptOverride: () => 'Delegate work with the agent_run tool and report the results.',
      noPromptTemplates: true, noThemes: true, noContextFiles: true,
    });
    await resourceLoader.reload();
    const { session } = await createAgentSession({
      cwd, agentDir, resourceLoader, modelRuntime, model: faux.getModel(),
      sessionManager: options.sessionManager ?? SessionManager.inMemory(cwd),
      settingsManager: SettingsManager.inMemory({ ...(options.codemode && { defaultTools: ['+codemode'] }),
        compaction: { enabled: false }, retry: { enabled: false } }),
    });
    parent = session;
    await session.bindExtensions({});
    if (!session.getToolDefinition('agent_run')) throw new Error(`Agents not loaded: ${JSON.stringify(resourceLoader.getExtensions().errors)}`);

    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`print-mode runner timed out after ${timeoutMs}ms`)), timeoutMs);
    });
    await Promise.race([Promise.all([session.prompt(prompt), options.duringTurn?.(session, shutdown)]), timeout]);
    return {
      parentSession: session, dispose, modelCalls: faux.state.callCount,
      responseText: session.getLastAssistantText()?.trim() ?? '',
      results: toolResults(session), waited: toolResults(session, 'wait'),
    };
  } catch (error) {
    void parent?.abort();
    await dispose();
    throw error;
  } finally {
    clearTimeout(timer);
  }
}
