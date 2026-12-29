'use strict';
const { Type: T, processCard, isCodeMode, ours } = require('./host.cjs');
const { controller } = require('./controller.cjs');
const { clean, report } = require('./notices.cjs');
const { stateLabel } = require('./render.cjs');
/** @import { ExtensionAPI, ToolDefinition } from '@earendil-works/pi-coding-agent' */
/** @import { Caller } from './types.ts' */
/** @import { Static } from 'typebox' */

const str = T.String({ minLength: 1 }), opt = T.Optional, strict = { additionalProperties: false };
const command = T.String({ minLength: 1, description: 'Bash from PATH, without a terminal. Ignores shellPath and shellCommandPrefix. stdout and stderr stream to one log. The result includes exitCode.' });
const code = T.String({ minLength: 1, description: 'Async JavaScript function body. The job runs in a separate Pi session without your conversation. Any subagents it launches stop when the job ends. It has Pi tools, its own Code Mode store and tools.sleep({ seconds }). It receives messages only via tools.wait. Output at completion, no exit code.' });
const options = {
  label: opt(T.String({ description: 'Plain-text label visible in the terminal and to peers.' })),
  stdin: opt(T.Boolean({ description: 'Bash only. Open an input pipe. Default false.' })),
  notify: opt(T.Boolean({ description: 'Default false. Send a completion notice with an output preview.' })),
  timeoutSeconds: opt(T.Integer({ minimum: 1, description: 'Time limit including startup. No deadline by default.' })),
};
const bash = ours(T.Object({ command, ...options }, strict));
const both = ours(T.Object({ command: opt(command), code: opt(code), ...options }, strict));
const output = T.Object({ id: str });
const lifetime = "Reloading, quitting or branching back before the launch stops the job and removes its log. Print and JSON runs don't wait for jobs.";
const scriptDescription = `Start a background job in the current directory. Returns its ID immediately. Supply command or code, not both. ${lifetime}`;
/** @typedef {Static<typeof both>} Params */

/** @param {ReturnType<typeof controller>} c @param {Caller} [caller] @param {boolean} [program] @returns {ToolDefinition} */
function definition(c, caller, program = false) {
  /** @type {ToolDefinition<typeof both>} */
  const tool = {
    name: 'job_run', label: 'Run job', parameters: both, outputSchema: output,
    description: program ? scriptDescription : `Start a background Bash command in the current directory. Returns its ID immediately. ${lifetime}`,
    ...processCard('job_run'),
    async execute(id, p, signal, _update, ctx) {
      const value = await c.start(id, p, ctx, signal, caller);
      return { content: [{ type: 'text', text: JSON.stringify(value) }], details: {}, structuredContent: value };
    },
  };
  const run = /** @type {ToolDefinition} */ (tool);
  if (!program) run.parameters = bash;
  return run;
}

/** @param {ExtensionAPI} pi @param {ReturnType<typeof controller>} c @param {Caller} [caller] */
function install(pi, c, caller) {
  // Pi caches argument validators by schema identity. Replace the definition,
  // never edit the schema in place. A loadout change may occur between turns.
  let enabled = false, active = false, bound = false;
  const run = definition(c, caller);
  run.prepareLoadout = ({ declared }) => {
    active = declared.some(t => t.name === 'codemode') && isCodeMode(pi.getAllTools().find(t => t.name === 'codemode'));
    if (bound && enabled !== active) queueMicrotask(refresh);
    return undefined;
  };
  function refresh() {
    if (!bound || active === enabled) return;
    let names;
    try { names = pi.getActiveTools(); }
    catch { return; }
    if (!names.includes('job_run')) return;
    enabled = active;
    pi.registerTool(enabled ? { ...run, description: scriptDescription, parameters: both } : run);
    if (pi.getActiveTools().some(name => !names.includes(name))) pi.setActiveTools(names);
  }
  pi.on('session_start', () => { bound = true; refresh(); });
  pi.on('session_shutdown', () => { bound = false; });
  pi.registerTool(run);
}

/** @param {ExtensionAPI} pi */
function background(pi) {
  const c = controller(pi, caller => [definition(c, caller, true)], (api, caller) => install(api, c, caller));
  install(pi, c);
  pi.registerCommand('jobs', {
    description: 'View background jobs, read their output or stop them',
    async handler(_args, ctx) {
      if (ctx.mode === 'tui') return require('./inspect.cjs').inspect(ctx, c, pi.events);
      const { items, warning } = c.activity();
      const rows = items.map(x => `${stateLabel(x.state)} ${x.label ? clean(x.label) + ' ' : ''}${x.id}`);
      const text = [warning, rows.length ? rows.join('\n') : 'No active background jobs in this conversation branch'].filter(Boolean).join('\n');
      report(ctx, text, 'info');
    },
  });
}
module.exports = background;
