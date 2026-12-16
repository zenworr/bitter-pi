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
  createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager,
  type AgentSession, type EventBus,
} from '@earendil-works/pi-coding-agent';
import { onTestFinished, vi } from 'vitest';

vi.setConfig({ testTimeout: 45_000 });

const extension = fileURLToPath(new URL('../../../extensions/agents.ts', import.meta.url));
export const managerKey = Symbol.for('pi-subagents:manager');

interface Manager {
  hasRunning(): boolean;
  waitForAll(): Promise<void>;
  getRecord(id: string): {
    model?: { provider: string; id: string; name: string };
    thinking?: string;
    invocation?: { modelId: string; modelName: string; thinking: string };
  } | undefined;
}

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
  return { cwd, agentDir, sessionDir, profile };
}

export function agentCall(args: { prompt: string; description: string; [key: string]: unknown }) {
  return fauxToolCall('agent', { subagent_type: 'general-purpose', ...args });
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

export function toolResults(ctx: Context | AgentSession, name = 'agent'): string[] {
  return ctx.messages.flatMap(message => message.role === 'toolResult' && message.toolName === name
    ? [message.content.map(block => block.type === 'text' ? block.text : '').join('')]
    : []);
}

export function receiptId(receipt: string, nested = false) {
  const pattern = nested ? /^Agent (\S+): / : /Agent ID: (\S+)/;
  const id = pattern.exec(receipt)?.[1];
  if (!id) throw new Error(`Missing agent ID in: ${receipt}`);
  return id;
}

export function poll(receipt: string, nested = false) {
  return fauxToolCall('agent_result', { agent_id: receiptId(receipt, nested), wait: true });
}

type Reply = string | FauxContentBlock | FauxContentBlock[] | AssistantMessage;
export type Responder = (ctx: Context, options?: SimpleStreamOptions) => Reply | Promise<Reply>;

// The parent can only relay a marker if it actually appeared in the tool result.
export function delegate(call: ReturnType<typeof agentCall>, child: Responder): Responder {
  return (ctx, options) => isSubagentContext(ctx) ? child(ctx, options) : toolResults(ctx)[0] ?? call;
}

interface RunOptions {
  workspace?: ReturnType<typeof project>;
  prompt?: string;
  respond?: Responder;
  sessionManager?: SessionManager;
  eventBus?: EventBus;
  extensionPaths?: string[];
  duringTurn?: (parent: AgentSession, shutdown: () => Promise<void>) => Promise<void>;
  hold?: boolean;
  timeoutMs?: number;
}

export async function runPrintMode(options: RunOptions) {
  const { respond, prompt = 'Delegate the work.', timeoutMs = 30_000 } = options;
  if (!respond) throw new Error('Provide a scripted responder');
  const { cwd, agentDir } = options.workspace ?? project();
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
    vi.stubEnv('HOME', agentDir).stubEnv('PI_CODING_AGENT_DIR', agentDir);
    const faux = fauxProvider({ models: [{ id: 'faux-1', contextWindow: 200_000 }] });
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
    const resourceLoader = new DefaultResourceLoader({
      cwd, agentDir, eventBus: options.eventBus,
      additionalExtensionPaths: [extension, ...(options.extensionPaths ?? [])],
      systemPromptOverride: () => 'Delegate work with the agent tool and report the results.',
      noPromptTemplates: true, noThemes: true, noContextFiles: true,
    });
    await resourceLoader.reload();
    const { session } = await createAgentSession({
      cwd, agentDir, resourceLoader, modelRuntime, model: faux.getModel(),
      sessionManager: options.sessionManager ?? SessionManager.inMemory(cwd),
      settingsManager: SettingsManager.inMemory({ compaction: { enabled: false }, retry: { enabled: false } }),
    });
    parent = session;
    await session.bindExtensions({});
    const manager = (globalThis as Record<symbol, Manager | undefined>)[managerKey];
    if (!manager) throw new Error(`No print-mode manager: ${JSON.stringify(resourceLoader.getExtensions().errors)}`);

    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`print-mode runner timed out after ${timeoutMs}ms`)), timeoutMs);
    });
    await Promise.race([Promise.all([session.prompt(prompt), options.duringTurn?.(session, shutdown)]), timeout]);
    // Optional SDK host fallback. With hold off the extension alone must drain background work.
    if (options.hold && manager.hasRunning()) {
      await Promise.race([manager.waitForAll(), timeout]);
      await Promise.race([session.prompt('Process the background results.'), timeout]);
    }
    return {
      parentSession: session, manager, dispose, modelCalls: faux.state.callCount,
      responseText: session.getLastAssistantText()?.trim() ?? '',
      results: toolResults(session),
    };
  } catch (error) {
    void parent?.abort();
    await dispose();
    throw error;
  } finally {
    clearTimeout(timer);
  }
}
