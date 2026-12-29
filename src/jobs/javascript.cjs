'use strict';
const { isCodeMode, claimWorker, loadProgram, launchTurns } = require('./host.cjs');
const { later, cancel } = require('./timer.cjs');
const { appendTail } = require('./output.cjs');
const { clean } = require('./notices.cjs');
const startProgram = launchTurns();
/** @import { ExtensionAPI, ExtensionToolContext, ToolDefinition } from '@earendil-works/pi-coding-agent' */
/** @import { Agents } from '../agents/agents.ts' */
/** @import { Job, Caller, OutputStream } from './types.ts' */
/** @typedef {Parameters<typeof import('./program.ts').program>[0]} Options */

// Snapshot the loadout, not the live tool context or its session. A job can
// still be starting when its creator returns, resumes or is evicted.
/** @param {ExtensionToolContext} ctx @param {ExtensionAPI} api @param {Caller['program']} [parent] */
function capture(ctx, api, parent) {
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
  return {
    creator: tools.includes('agent_run') ? parent?.creator ?? {
      prompt: ctx.getSystemPrompt(), thinking: ctx.thinkingLevel ?? api.getThinkingLevel(),
      tools: definitions.filter(t => t.promptGuidelines?.length)
        .map(({ name, promptGuidelines }) => ({ name, promptGuidelines: promptGuidelines?.slice() })),
    } : undefined,
    ctx: { cwd: ctx.cwd, trusted: ctx.isProjectTrusted(), model: ctx.model, modelRegistry: parent?.modelRegistry ?? ctx.modelRegistry, tools },
    pending: parent ? pending.filter(ns => parent.pending.includes(ns)) : pending,
    models: !!driver?.description.includes('`models`'),
  };
}

/** @param {Job} j @param {string} code @param {ReturnType<typeof capture>} launch
 * @param {ExtensionAPI} root @param {{ agents?: Pick<Agents, 'program'> }} hub @param {Caller} scope @param {ToolDefinition[]} customTools
 * @param {Options['usage']} usage @param {() => void} changed @param {() => void} done @param {OutputStream} out */
function runProgram(j, code, launch, root, hub, scope, customTools, usage, changed, done, out) {
  const release = claimWorker();
  const controller = new AbortController();
  const { signal } = controller;
  /** @type {ReturnType<Agents['program']> | undefined} */ let agents;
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
  /** @param {unknown} e */
  function fail(e) {
    const message = e instanceof Error ? e.message : String(e);
    // Keep diagnostics bounded even when the exception includes the input.
    const reason = clean(message).trim().slice(-400) || 'JavaScript job failed';
    j.error = j.error ? reason + '; ' + j.error : reason;
  }
  async function execute() {
    try {
      const { program } = await loadProgram();
      await startProgram();
      signal.throwIfAborted();
      if (launch.creator && hub.agents) {
        agents = hub.agents.program(j.line, launch.creator);
        // Separately installed Agents 3.0 accepts the creator on the returned owner instead.
        if ('inherit' in agents && typeof agents.inherit === 'function') agents.inherit(launch.creator);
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
module.exports = { capture, runProgram };
