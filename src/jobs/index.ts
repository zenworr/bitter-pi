import { Type as T, type Static } from 'typebox';
import { processCard } from '../shared/cards.ts';
import { isCodeMode, ours } from '../shared/loadout.ts';
import { controller } from './controller.ts';
import { clean } from './notices.ts';
import { notify } from '../shared/notify.ts';
import { stateLabel } from './render.ts';
import type { ExtensionAPI, ToolDefinition } from '@earendil-works/pi-coding-agent';
import type { JobInputs } from '../shared/inputs.ts';
import type { Caller } from './types.ts';

const str = T.String({ minLength: 1 }), opt = T.Optional, strict = { additionalProperties: false };
const command = T.String({ minLength: 1, description: 'Bash from PATH, without a terminal. Ignores shellPath and shellCommandPrefix. stdout and stderr stream to one log. The result includes exitCode.' });
const code = T.String({ minLength: 1, description: 'Async JavaScript function body. The job runs in a separate Pi session without your conversation. Any subagents it launches stop when the job ends. It has Pi tools, its own Code Mode store and tools.sleep({ seconds }). It receives messages only via tools.wait. Output at completion, no exit code.' });
const options = {
  label: opt(T.String({ description: 'Plain-text label visible in the terminal and to peers.' })),
  notify: opt(T.Boolean({ description: 'Default false. Send a completion notice with an output preview.' })),
  timeoutSeconds: opt(T.Integer({ minimum: 1, description: 'Time limit including startup. No deadline by default.' })),
};
const script = ours(T.Object({ code, ...options }, strict));
const stdin = opt(T.Boolean({ description: 'Bash only. Open an input pipe. Default false.' }));
const bash = ours(T.Object({ command, stdin, ...options }, strict));
const both = ours(T.Object({ command: opt(command), code: opt(code), stdin, ...options }, strict));
const output = T.Object({ id: str });
const lifetime = "Reloading, quitting or branching back before the launch stops the job and removes its log. Print and JSON runs don't wait for jobs.";
const codeDescription = 'Start a background JavaScript job. Requires active Code Mode. Returns its ID immediately. Closing the session or branching back before the launch stops the job and removes its log.';
const bashDescription = `Start a background Bash command in the current directory. Returns its ID immediately. ${lifetime}`;
const bothDescription = `Start a background job in the current directory. Returns its ID immediately. Supply command or code, not both. ${lifetime}`;
export type Params = Static<typeof both>;

function definition(c: ReturnType<typeof controller>, caller?: Caller, withCode = false): ToolDefinition {
  const tool: ToolDefinition<typeof both | typeof script | typeof bash> = {
    name: 'job_run', label: 'Run job', outputSchema: output,
    parameters: c.scriptOnly ? script : withCode ? both : bash,
    description: c.scriptOnly ? codeDescription : withCode ? bothDescription : bashDescription,
    ...processCard('job_run'),
    async execute(id, p, signal, _update, ctx) {
      const value = await c.start(id, p, ctx, signal, caller);
      return { content: [{ type: 'text', text: JSON.stringify(value) }], details: {}, structuredContent: value };
    },
  };
  return tool;
}

function install(pi: ExtensionAPI, c: ReturnType<typeof controller>, caller?: Caller) {
  // Pi caches argument validators by schema identity. Replace the definition,
  // never edit the schema in place. A loadout change may occur between turns.
  let enabled = false, active = false, bound = false;
  const run = definition(c, caller);
  run.prepareLoadout = ({ declared }) => {
    active = declared.some(t => t.name === 'codemode') && isCodeMode(pi.getAllTools().find(t => t.name === 'codemode'));
    if (c.scriptOnly) return active ? undefined : { hiddenDeclarations: ['job_run'] };
    if (bound && enabled !== active) queueMicrotask(refresh);
    return undefined;
  };
  if (c.scriptOnly) return pi.registerTool(run);
  function refresh() {
    if (!bound || active === enabled) return;
    let names;
    try { names = pi.getActiveTools(); }
    catch { return; }
    if (!names.includes('job_run')) return;
    enabled = active;
    pi.registerTool(enabled ? { ...run, description: bothDescription, parameters: both } : run);
    if (pi.getActiveTools().some(name => !names.includes(name))) pi.setActiveTools(names);
  }
  pi.on('session_start', () => { bound = true; refresh(); });
  pi.on('session_shutdown', () => { bound = false; });
  pi.registerTool(run);
}

export default function background(pi: ExtensionAPI, inputs?: JobInputs) {
  const c = controller(pi, caller => [definition(c, caller, true)], (api, caller) => install(api, c, caller), inputs);
  install(pi, c);
  pi.registerCommand('jobs', {
    description: 'View background jobs, read their output or stop them',
    async handler(_args, ctx) {
      if (ctx.mode === 'tui') return (await import('./inspect.ts')).inspect(ctx, c, pi.events);
      const { items, warning } = c.activity();
      const rows = items.map(x => `${stateLabel(x.state)} ${x.label ? clean(x.label) + ' ' : ''}${x.id}`);
      const text = [warning, rows.length ? rows.join('\n') : 'No active background jobs in this conversation branch'].filter(Boolean).join('\n');
      notify(ctx, text, 'info');
    },
  });
}
