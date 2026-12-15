import type { Agents } from './agents.ts';
import type { Args, Context, Job } from './types.ts';
import { errorText } from './records.ts';

const managerKey = Symbol.for('pi-subagents:manager');
const features = ['consume', 'steer', 'get', 'list', 'owned-lifecycle', 'stop-settles', 'settling',
  'notification-pending', 'delivery-pending', 'saved-records'];
type Options = Pick<Args, 'description' | 'thinking' | 'isolated' | 'isolation' | 'name'> & {
  model?: string | { provider: string; id: string }; inheritContext?: boolean; cwd?: string; maxMinutes?: number;
  thinkingLevel?: Args['thinking']; disallowedTools?: string[]; maxTurns?: number; signal?: AbortSignal;
};
type Call = { requestId: string; agentId: string; message: string; type: string; prompt: string; options?: Options; settleTimeoutMs?: number };

export function rpc(app: Agents) {
  const { events } = app.pi;
  function spawn(ctx: Context, type: string, prompt: string, opts?: Options) {
    const model = opts?.model ?? undefined;
    if (model && typeof model !== 'string' && (typeof model.provider !== 'string' || !model.provider || model.provider.includes('/') || !model.id || typeof model.id !== 'string'))
      throw Error('Expected a model with provider and id.');
    opts?.signal?.throwIfAborted();
    const j = app.spawn(ctx, {
      prompt, subagent_type: type, description: opts?.description ?? type, inherit_context: opts?.inheritContext,
      name: opts?.name, thinking: opts?.thinkingLevel ?? opts?.thinking, max_minutes: opts?.maxMinutes, isolated: opts?.isolated,
      disallowedTools: opts?.disallowedTools, maxTurns: opts?.maxTurns,
      isolation: opts?.isolation, model: typeof model === 'object' ? `${model.provider}/${model.id}` : model,
    }, undefined, undefined, opts?.cwd, true);
    if (opts?.signal) {
      const stop = () => app.stop(j);
      opts.signal.addEventListener('abort', stop, { once: true });
      void j.done.then(() => opts.signal?.removeEventListener('abort', stop));
    }
    return j;
  }
  const manager = {
    hasRunning: () => !!app.running().length, waitForAll: () => app.waitForAll(), listAgents: () => app.list(),
    getRecord: (id: string) => app.list().find(j => j.id === id),
    spawn: (_: unknown, ctx: Context, type: string, task: string, opts?: Options) => spawn(ctx, type, task, opts).id,
  };
  if (!Reflect.get(globalThis, managerKey)) Reflect.set(globalThis, managerKey, manager);
  function owned(id: string) {
    const j = app.jobs.get(id);
    if (!j) throw Error('Agent not found');
    if (j.owner) throw Error('Agent is owned by another agent');
    return j;
  }
  const methods: Record<string, (a: Call) => unknown> = {
    ping: () => ({ version: 2, features }),
    list: () => ({ agents: [...app.jobs.values()].map(j => app.info(j)), ...(app.pending.size && { deliveryPending: true }) }),
    // Older session reload guards query both queues before allowing a restart.
    workflow_list: () => ({ workflows: [] }),
    get: ({ agentId }) => {
      const j = app.jobs.get(agentId);
      if (j) return { agent: app.info(j) };
      const saved = app.records.saved.get(agentId);
      if (!saved) throw Error('Agent not found');
      return { agent: { ...app.info(saved), saved: true } };
    },
    async spawn({ type, prompt, options }) {
      const j = spawn(app.ctx!, type, prompt, options);
      if (j.status !== 'queued') await j.started;
      if (j.error && !j.session) throw Error(j.error);
      return { id: j.id };
    },
    consume({ agentId }) {
      if (!app.consume(owned(agentId))) throw Error('Agent not found or still running');
    },
    steer({ agentId, message }) {
      if (typeof message !== 'string' || !message.trim()) throw Error('Steer message must be a non-empty string');
      if (!app.steer(owned(agentId), message)) throw Error('Agent is not running');
    },
    async stop({ agentId, settleTimeoutMs = 5000 }) {
      if (!Number.isFinite(settleTimeoutMs)) throw Error('settleTimeoutMs must be a number of milliseconds');
      const j = owned(agentId);
      if (!app.stop(j) && !app.settling(j)) throw Error('Agent is not running');
      let timer: NodeJS.Timeout | undefined;
      const settle = async (parent: Job) => {
        await parent.done;
        await Promise.all([parent.abandoned, ...[...app.jobs.values()].filter(k => k.owner?.id === parent.id).map(settle)]);
      };
      try {
        return { settled: await Promise.race([settle(j).then(() => true),
          new Promise(resolve => { timer = setTimeout(() => resolve(false), Math.max(0, Math.min(60_000, settleTimeoutMs))); })]) };
      } finally { clearTimeout(timer); }
    },
  };
  const off = Object.entries(methods).map(([name, method]) => {
    const channel = `subagents:rpc:${name}`;
    return events.on(channel, async raw => {
      const args = raw as Call;
      if (!args?.requestId) return;
      const reply = `${channel}:reply:${args.requestId}`;
      try { events.emit(reply, { success: true, data: await method(args) }); }
      catch (error) { events.emit(reply, { success: false, error: errorText(error) }); }
    });
  });
  events.emit('subagents:ready', {});
  return () => {
    for (const unsubscribe of off) unsubscribe();
    if (Reflect.get(globalThis, managerKey) === manager) Reflect.deleteProperty(globalThis, managerKey);
    events.emit('subagents:disposed', {});
  };
}
