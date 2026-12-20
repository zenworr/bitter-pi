'use strict';
const { Type: T, processCard } = require('./host.cjs');
const { controller } = require('./controller.cjs');
const { clean } = require('./notices.cjs');
/** @import { ExtensionAPI, ToolDefinition } from '@earendil-works/pi-coding-agent' */
/** @import { Caller } from './types.ts' */
/** @import { Static } from 'typebox' */

const str = T.String({ minLength: 1 }), opt = T.Optional, strict = { additionalProperties: false };
const options = {
  label: opt(T.String({ description: 'Plain-text label for display.' })),
  stdin: opt(T.Boolean({ description: 'Bash only. Open an input pipe for send. Default false.' })),
  notify: opt(T.Boolean({ description: 'Send a completion notice with a short output tail. Default false.' })),
  timeoutSeconds: opt(T.Integer({ minimum: 1, description: 'Stops the job after this many seconds. No time limit by default.' })),
};
const bash = T.Object({ command: str, ...options }, strict);
const both = T.Object({ command: opt(str), code: opt(str), ...options }, strict);
const output = T.Object({ id: str });
const scriptDescription = 'Start a job and return its ID. Supply either command (Bash, no TTY) or code (a self-contained Code Mode function body with its own store and tools.sleep({ seconds })). Bash output streams to a log. Script output is available at completion.';
/** @typedef {Static<typeof both>} Params */

/** @param {ReturnType<typeof controller>} c @param {Caller} [caller] @param {boolean} [program] @returns {ToolDefinition} */
function definition(c, caller, program = false) {
  /** @type {ToolDefinition<typeof both>} */
  const tool = {
    name: 'job_run', label: 'Run job', parameters: both, outputSchema: output,
    description: program ? scriptDescription : 'Start a Bash command in the background without a TTY. Returns a job ID.',
    ...processCard('job_run'),
    async execute(id, p, signal, _update, ctx) {
      if (p.label && clean(p.label) !== p.label) throw Error('invalid: plain text label required');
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
    active = declared.some(t => t.name === 'codemode');
    if (bound && enabled !== active) queueMicrotask(refresh);
    return undefined;
  };
  function refresh() {
    if (!bound || active === enabled) return;
    let names;
    try { names = pi.getActiveTools(); }
    catch { return; }
    if (!names.includes('job_run')) return;
    enabled = names.includes('codemode');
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
    description: 'Inspect job activity, view logs and stop work',
    async handler(_args, ctx) {
      if (ctx.mode === 'tui') return require('./inspect.cjs').inspect(ctx, c, pi.events);
      const { items, warning } = c.activity();
      const rows = items.map(x => `${x.state} ${x.label ? clean(x.label) + ' ' : ''}${x.id}`);
      const text = [warning, rows.length ? rows.join('\n') : 'No activity on this branch'].filter(Boolean).join('\n');
      if (ctx.mode === 'print') process.stdout.write(text + '\n');
      else ctx.ui.notify(text, 'info');
    },
  });
}
module.exports = background;
