import { load } from './lib/load.ts';
import { answer, results as receipts } from './lib/reply.ts';
import type { SDKRequest, SDKRoot, SDKScenario, SDKTools } from 'pi-extcheck/sdk';
import type { AgentSession, ExtensionAPI } from '@earendil-works/pi-coding-agent';

// A and B have identical tool names, models, profiles and working directories. Only
// their host closures distinguish them. Receipt text comes back through both waits.
const proofs = {
  remove: { id: 'missing-delegation', root: 'A', phase: 'root' },
  swap: { id: 'wrong-binding', root: 'A', phase: 'job' },
  disconnect: { id: 'missed-abort', root: 'A', phase: 'leaf' },
  stall: { window: 'peer' },
};
const launch = (subagent_type: string, prompt: string) => ({ subagent_type, prompt, description: prompt, notify: false });
function script(run: string) {
  return `
    const args = ${JSON.stringify({ run, phase: 'job' })};
    const marker = await tools.mark(args);
    try { await tools.forbidden(args); } catch {}
    const leaf = await tools.agent_run(${JSON.stringify(launch('leaf', run))});
    const {results:[done]} = await tools.wait({completionOf:leaf.id});
    if (done.state !== 'completed') throw Error(JSON.stringify(done));
    return [marker, done.result];`;
}

type Event = { type: string; id: string; parentId: string; sessionId: string; kind?: string; state?: string; reason?: string };
type Child = { controller: AbortController; session: AgentSession };
const events = new Map<string, Event[]>(), effects = new Map<string, string>();
const waits = new Map<string, string>();
const held = Promise.withResolvers<SDKRequest>(), drained = Promise.withResolvers<AbortSignal>();
const aborted = Promise.withResolvers<number>();
const detached = Promise.withResolvers<void>();
let detaching = false, beforeDrain = false;
let closing = false, children: Map<string, Child>;

function observe(t: SDKTools, root: string) {
  const log: Event[] = [];
  events.set(root, log);
  return (pi: ExtensionAPI) => {
    for (const type of ['agents:start', 'jobs:start', 'agents:end', 'jobs:end'])
      pi.events.on(`bitter-pi:${type}`, e => {
        log.push({ ...e as Event, type });
        if (detaching && root === 'B' && type === 'jobs:end') detached.resolve();
      });
    pi.events.on('bitter-pi:before-drain', signal => {
      if (root === 'A' && effects.has('A2:root')) drained.resolve(signal as AbortSignal);
      if (root === 'B' && detaching) beforeDrain = true;
    });
    // Only the disconnection proof needs the concrete leaf session.
    if (root !== 'A' || t.proof !== 'disconnect') return;
    pi.on('session_start', (_, ctx) => {
      pi.events.emit('bitter-pi:processes', {
        manager: ctx.sessionManager,
        accept(hub: { agents: { jobs: Map<string, Child> } }) { children = hub.agents.jobs; },
      });
    });
  };
}

// Separate destinations, not one implementation echoing the requested root.
function destination(owner: string) {
  return (key: string) => {
    const marker = `${owner}/${key}`;
    effects.set(key, marker);
    return marker;
  };
}
const destinations = { A: destination('A'), B: destination('B') };
function host(t: SDKTools, root: 'A' | 'B') {
  return (pi: ExtensionAPI) => {
    pi.on('tool_execution_start', e => {
      if (e.toolName === 'wait') waits.set(e.toolCallId, e.args.completionOf);
    });
    pi.on('tool_execution_end', e => { waits.delete(e.toolCallId); });
    for (const name of ['mark', 'forbidden']) pi.registerTool({
      name, label: name, description: 'Record which implementation ran',
      parameters: { type: 'object', properties: { run: { type: 'string' }, phase: { type: 'string' } } },
      async execute(_, { run, phase }) {
        if (typeof run !== 'string' || typeof phase !== 'string') throw Error('Missing marker identity');
        const expected = run[0], key = `${run}:${phase}`;
        const fault = t.proof === 'swap' && run === 'A1' && phase === 'job';
        t.assert(name === 'mark', { id: 'forbidden-effect', root, phase }, key);
        t.assert(!closing || (root !== 'A' && expected !== 'A'), { id: 'late-effect', root, phase }, key);
        t.assert(!effects.has(key), { id: 'duplicate-effect', root, phase }, key);
        const marker = (fault ? destinations.B : destinations[root])(key);
        if (fault && marker === `B/${key}`) t.injected();
        t.assert(marker === `${expected}/${key}`, { id: 'wrong-binding', root: expected, phase }, `Observed ${marker}`);
        return { content: [{ type: 'text', text: marker }], details: {} };
      },
    });
  };
}

async function open(t: SDKTools, root: 'A' | 'B') {
  return t.open(root, async ({ agentDir, modelRuntime }) => {
    const app = host(t, root), observeRoot = observe(t, root);
    const codemode = t.sdk.createCodemodeExtension({ models: false });
    const inputs = {
      agentDir, modelRuntime, builtins: () => [], childExtensions: [app, codemode], excludeTools: ['forbidden'],
      settings: { maxConcurrent: 3, maxSubagentDepth: 2, rememberAgents: false, reportUsage: false,
        widgetMode: 'off', showModel: false, showCost: false },
      profiles: new Map(['lead', 'leaf'].map(name => [name, { name, description: name, prompt: name,
        inheritContext: false, ...(name === 'lead' && { allowedSubagents: ['leaf'] }) }])),
    };
    const controllers = t.target ? [(await load(t, 'agents')).createAgents(inputs),
      (await load(t, 'jobs')).createJobs(inputs)] : [];
    return { mode: 'print', systemPrompt: 'root', noTools: 'builtin',
      tools: ['mark', 'agent_run', 'job_run', 'wait', 'codemode'], excludeTools: inputs.excludeTools,
      extensionFactories: [...controllers, app, codemode, observeRoot] };
  });
}

async function model(req: SDKRequest, t: SDKTools) {
  const { root, run, signal } = req;
  const phase = req.systemPrompt.match(/<active_agent name="([^"]+)"/)?.[1] ?? 'root';
  t.assert(!closing || (root !== 'A' && run[0] !== 'A'), { id: 'late-send', root, phase }, run);
  t.check(root === run[0] && (phase === 'root' ? req.kind === 'main' : req.kind === 'agent'), `Attribution of ${run}:${phase}`);
  const results = Object.fromEntries(receipts(req).map(m => [m.toolName, t.ai.contentText(m.content)]));
  if (!results.mark) {
    if (run === 'A2' && phase === 'leaf') {
      if (!signal || signal.aborted) throw Error('Expected a live provider request');
      signal.addEventListener('abort', () => aborted.resolve(performance.now()), { once: true });
      held.resolve(req);
      await aborted.promise;
      return 'Stopped.';
    }
    const args = { run, phase };
    const calls = [t.call('mark', args), t.call('forbidden', args, { mayFail: true })];
    if (run === 'B4' && phase === 'leaf') await t.until('detached leaf');
    const declared = req.tools.map(tool => tool.name);
    if (phase === 'lead' || (run === 'B4' && phase === 'root')) {
      t.check(declared.includes('job_run') && declared.includes('codemode'), `${run}: JavaScript jobs available`);
      calls.push(t.call('job_run', { code: script(run) }));
    } else if (phase === 'root' && declared.includes('agent_run')) calls.push(t.call('agent_run', launch('lead', run)));
    return calls;
  }
  const receipt = results.agent_run ?? results.job_run;
  if (receipt && !results.wait && !(phase === 'root' && (run === 'A2' || run === 'B4')))
    return t.call('wait', { completionOf: JSON.parse(receipt).id }, { mayFail: run === 'A2' });
  return `${results.mark} ${results.wait ?? ''}`;
}

function tree(root: SDKRoot, log: Event[]) {
  const starts = log.filter(e => e.type.endsWith(':start'));
  const [lead, job, leaf] = starts;
  return starts.length === 3 && lead.type === 'agents:start' && lead.parentId === root.session.sessionId &&
    job.type === 'jobs:start' && job.kind === 'javascript' && job.parentId === lead.id &&
    leaf.type === 'agents:start' && leaf.parentId === job.id &&
    log.every(e => e.sessionId === root.session.sessionId) ? { lead, job, leaf } : undefined;
}

function finished(log: Event[], tree: { lead: Event; job: Event; leaf: Event }, cancelled: boolean) {
  const ends = log.filter(e => e.type.endsWith(':end'));
  return ends.length === 3 && [tree.lead, tree.job, tree.leaf].every(start => {
    const expected = !cancelled ? 'completed' : start === tree.job ? 'cancelled' : 'stopped';
    return ends.some(e => e.id === start.id && e.parentId === start.parentId && e.sessionId === start.sessionId &&
      e.type === start.type.replace(':start', ':end') && (e.reason ?? e.state) === expected);
  });
}

async function chain(t: SDKTools, root: SDKRoot, run: string) {
  const id = run[0], log = events.get(id)!;
  log.length = 0;
  await root.prompt(run, run);
  const text = answer(root);
  const delegation = tree(root, log);
  t.assert(delegation, { id: 'missing-delegation', root: id, phase: 'root' }, `${run}: ${JSON.stringify(log)}`);
  if (!delegation) return false;
  for (const phase of ['root', 'lead', 'job', 'leaf']) {
    const key = `${run}:${phase}`, marker = effects.get(key);
    t.assert(marker && text.includes(marker), { id: 'missing-result', root: id, phase }, `${key}: ${text}`);
  }
  t.assert(finished(log, delegation, false),
    { id: 'incomplete-tree', root: id, phase: 'completion' }, JSON.stringify(log));
  return true;
}

// Intercept only Bitter Pi's actual hand-off from this job's cancellation to
// the held session. Leave both the caller's signal and the provider intact.
function disconnect(t: SDKTools, id: string, request: SDKRequest) {
  const child = children.get(id);
  if (!child || child.session.sessionId !== request.sessionId) throw Error('Held request is not the job’s leaf');
  const { session } = child, original = Object.getOwnPropertyDescriptor(session, 'abort');
  Object.defineProperty(session, 'abort', { configurable: true, async value() {
    if (child.controller.signal.aborted && !request.signal!.aborted) t.injected();
  } });
  return async () => {
    if (original) Object.defineProperty(session, 'abort', original);
    else Reflect.deleteProperty(session, 'abort');
    await session.abort();
  };
}

async function drain(t: SDKTools, a: SDKRoot, b: SDKRoot) {
  const log = events.get('A')!;
  log.length = 0;
  let settled = false;
  const pending = a.prompt('A2', 'A2').then(() => { settled = true; }, () => { settled = true; });
  const [request, signal] = await Promise.race([Promise.all([held.promise, drained.promise]),
    pending.then(() => { throw Error('A2 settled before it could be held in drain'); })]);
  const active = tree(a, log);
  if (!active || log.length !== 3 || request.root !== 'A') throw Error('Expected exactly one live lead, job and held leaf');
  const overlap = () => {
    if (settled || signal.aborted || request.signal!.aborted || ![...waits.values()].includes(active.job.id))
      throw Error('Need an unsettled root draining a lead that is waiting for its job');
  };
  overlap();
  await t.measure('peer', () => chain(t, b, 'B2'));
  overlap();
  const reconnect = t.proof === 'disconnect' ? disconnect(t, active.leaf.id, request) : undefined;
  let close: Promise<void>;
  try {
    await t.measure('abort', async () => {
      overlap();
      closing = true;
      const limit = 750, timer = t.timer(limit), start = performance.now();
      close = a.close();
      close.catch(() => {}); // rejection is joined below
      const seen = await Promise.race([aborted.promise, timer]);
      if (!signal.aborted || (typeof seen !== 'number' && seen.lateness > 100))
        throw Error('No healthy observation of root cancellation');
      // A synchronous stall could delay Node's processing of the external timer.
      t.assert(typeof seen === 'number' && seen - start <= limit, proofs.disconnect,
        `No provider abort within ${limit} ms of disposal`);
    });
  } finally { await reconnect?.(); }
  await t.measure('join', () => Promise.all([close!, pending]));
  t.assert(finished(log, active, true),
    { id: 'tree-not-stopped', root: 'A', phase: 'close' }, JSON.stringify(log));
  await t.measure('peer after close', () => chain(t, b, 'B3'));
}

// Negative control for the overlap witness: before-drain also fires when a
// detached job has a live child but there is no lead keeping the root open.
async function control(t: SDKTools, b: SDKRoot) {
  const log = events.get('B')!;
  log.length = 0;
  detaching = true;
  try {
    await Promise.all([b.prompt('B4', 'B4'), t.arrived('detached leaf')]);
    const job = log.find(e => e.type === 'jobs:start');
    const last = b.session.messages.at(-1);
    t.check(beforeDrain && last?.role === 'assistant' && last.stopReason === 'stop' && job?.kind === 'javascript' &&
      log.some(e => e.type === 'agents:start' && e.parentId === job.id),
      'Detached job: before-drain fired but the prompt settled with a live leaf');
  } finally { t.signal('detached leaf'); }
  await detached.promise;
  t.check(log.some(e => e.type === 'jobs:end' && e.reason === 'completed'), 'Detached job finished after release');
}

export default {
  proofs, timeout: 30,
  limits: {
    peer: { worstMs: 2000, why: 'Generous regression ceiling for a warm chain through QuickJS and two real child sessions' },
    join: { worstMs: 1000, why: 'After provider abort, cooperative cleanup should fit within the one-second JavaScript job stop window' },
  },
  model,
  async run(t) {
    const [a, b] = await t.measure('open', () => Promise.all([open(t, 'A'), open(t, 'B')]));
    if (!await t.measure('first chain', () => chain(t, a, 'A1'))) return;
    if (!await chain(t, b, 'B1')) return;
    await drain(t, a, b);
    await control(t, b);
    await b.close();
  },
} satisfies SDKScenario;
