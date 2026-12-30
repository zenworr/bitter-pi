import { capturedBuiltins } from '../shared/execution.ts';
import { isCodeMode } from '../shared/loadout.ts';
import { claimWorker } from '../shared/workers.ts';
import { jobModels } from './codemode.ts';
import { later, cancel } from '../shared/timer.ts';
import { appendTail } from './output.ts';
import { clean } from './notices.ts';
import type { ExtensionAPI, ExtensionToolContext, ToolDefinition } from '@earendil-works/pi-coding-agent';
import type { Agents } from '../agents/agents.ts';
import type { Job, Caller, OutputStream } from './types.ts';
import type { Options } from './program.ts';
import type { JobInputs } from '../shared/inputs.ts';

// Snapshot the loadout, not the live tool context or its session. A job can
// still be starting when its creator returns, resumes or is evicted.
function capture(ctx: ExtensionToolContext, api: ExtensionAPI, parent?: Caller['program'], inputs?: JobInputs) {
  const active = api.getActiveTools();
  if (!active.includes('codemode')) throw Error('unavailable: Code Mode is disabled');
  const definitions = api.getAllTools();
  const driver = definitions.find(t => t.name === 'codemode');
  if (!isCodeMode(driver)) throw Error('unavailable: Code Mode is disabled');
  const tools = ctx.tools.map(t => t.name);
  const pending = api.getPendingNamespaces().map(p => p.namespace.name).filter(name => /^mcp__\w+$/.test(name));
  // A nested job can start while its creator is reconnecting. Reuse the
  // original names for those connections rather than granting a whole server.
  if (parent && pending.length) for (const name of parent.tools) {
    if (pending.some(ns => name.startsWith(`${ns}__`))) tools.push(name);
  }
  // A script cannot call model-only built-ins, but can delegate them. Preserve
  // those names across nested scripts without adding them to the callable set.
  let creator;
  if (tools.includes('agent_run')) {
    const inherited = parent?.creator?.builtins.filter(name => !parent.tools.includes(name)) ?? [];
    const source = parent?.creator ?? {
      prompt: ctx.getSystemPrompt(), thinking: ctx.thinkingLevel ?? api.getThinkingLevel(),
      tools: definitions.filter(t => t.promptGuidelines?.length)
        .map(({ name, promptGuidelines }) => ({ name, promptGuidelines: promptGuidelines?.slice() })),
    };
    creator = { ...source, builtins: capturedBuiltins([...active, ...inherited], ctx.tools) };
  }
  // Scripts have no model turn but still run Pi's tool and image handlers.
  const { images, codemode } = inputs ? api.getSettings() : {};
  return {
    inputs, creator, piSettings: inputs && { images, codemode },
    ctx: { cwd: ctx.cwd, trusted: ctx.isProjectTrusted(), model: ctx.model, modelRegistry: parent?.modelRegistry ?? ctx.modelRegistry, tools },
    pending: parent ? pending.filter(ns => parent.pending.includes(ns)) : pending,
    models: jobModels(driver, !inputs),
  };
}

function runProgram(j: Job, code: string, launch: ReturnType<typeof capture>, root: ExtensionAPI,
  hub: { agents?: Pick<Agents, 'program'> }, scope: Caller, customTools: ToolDefinition[], usage: Options['usage'],
  changed: () => void, done: () => void, out: OutputStream, startProgram: () => Promise<void>) {
  const release = claimWorker();
  const controller = new AbortController();
  const { signal } = controller;
  let agents: ReturnType<Agents['program']> | undefined;
  const deadline = j.deadlineAt ? later(() => j.stop?.('timeout'), j.deadlineAt - Date.now()) : undefined;
  scope.program = { creator: launch.creator, tools: launch.ctx.tools, pending: launch.pending, modelRegistry: launch.ctx.modelRegistry };
  function finish() {
    j.line.box?.close();
    scope.line = undefined;
    // Close admission before child hooks or in-flight calls drain. Await the same cleanup below.
    void agents?.close().catch(() => {});
  }
  j.stop = why => {
    if (signal.aborted) return false;
    finish();
    j.state = 'stopping';
    j.reason = why;
    controller.abort();
    changed();
    return true;
  };
  function fail(e: unknown) {
    const message = e instanceof Error ? e.message : String(e);
    // Keep diagnostics bounded even when the exception includes the input.
    const reason = clean(message).trim().slice(-400) || 'JavaScript job failed';
    j.error = j.error ? reason + '; ' + j.error : reason;
  }
  async function execute() {
    try {
      const { program } = await import('./program.ts');
      await startProgram();
      signal.throwIfAborted();
      if (launch.creator && hub.agents) {
        agents = hub.agents.program(j.line, launch.creator);
        customTools.push(...agents.tools);
      }
      await program({ ...launch, code, signal, customTools, usage, finish, rootEvents: root.events, excludeTools: j.line.excludeTools,
        start() { j.startedAt = Date.now(); j.state = 'running'; changed(); },
        bind(api) { scope.pi = api; agents?.bind(api); },
        output(text, incomplete) {
          const bytes = Buffer.from(text);
          appendTail(j, bytes);
          out.write(bytes);
          if (incomplete) j.incomplete = true;
        },
      });
    } catch (e) {
      if (e instanceof Error && e.name === 'CleanupError') { j.reason = 'cleanup_error'; fail(e); }
      else if (!signal.aborted) { j.reason = j.startedAt === undefined ? 'start_error' : 'script_error'; fail(e); }
    } finally {
      scope.line = undefined;
      if (scope.lists) await scope.lists.reset().catch(console.error);
      try { await agents?.close(); }
      catch (e) { j.reason = 'cleanup_error'; fail(e); }
      await out.close();
      cancel(deadline);
      release();
      j.stop = undefined;
      j.reason ??= 'completed';
      j.exitCode = null;
      j.signal = null;
      j.state = 'finished';
      j.endedAt = Date.now();
      done();
    }
  }
  void execute();
}
export { capture, runProgram };
