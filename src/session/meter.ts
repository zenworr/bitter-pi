import { calculateContextTokens, estimateTokens, type ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { addMeters, meter, meterAllowed, workSource, type Work } from '../shared/meter.ts';

const tokens = (n: number) => n >= 1000 ? `${Math.round(n / 100) / 10}k` : String(n);
function elapsed(ms: number) {
  if (ms < 999.5) return `${Math.round(ms)}ms`;
  const seconds = Math.round(ms / 1000);
  return seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m${seconds % 60}s`;
}

function work(counts: ReturnType<Work>) {
  if (!counts) return '';
  const { jobs, agents, queued } = counts;
  if (!(jobs || agents || queued)) return '';
  const count = (n: number, kind: string) => `${n} ${kind}${n === 1 ? '' : 's'}`;
  const live = [jobs && count(jobs, 'job'), agents && count(agents, 'agent')].filter(Boolean).join(', ');
  const waiting = `${agents ? queued : count(queued, 'agent')} queued`;
  return live ? ` • running ${live}` + (queued ? ` (+${waiting})` : '') : ` • ${waiting}`;
}

// message_end sees the normalized outer results (including Code Mode), not their
// nested calls. A permanent turn_end listener would rebuild Pi's entire branch.
export function registerMeter(pi: ExtensionAPI) {
  let read: Work | undefined;
  pi.on('agent_start', (_, ctx) => { read = workSource(pi, ctx); });
  let remaining = 0, used = 0, window = 0, added = 0, start: number | undefined;
  pi.on('tool_execution_start', e => {
    if (remaining && e.parentToolCallId === undefined) start ??= performance.now();
  });
  pi.on('message_end', ({ message }, ctx) => {
    if (ctx.signal?.aborted) return;
    if (message.role === 'assistant') {
      remaining = added = 0;
      start = undefined;
      if (!['stop', 'length', 'toolUse'].includes(message.stopReason)) return;
      const model = ctx.model?.provider === message.provider && ctx.model.id === message.model
        ? ctx.model : ctx.modelRegistry.find(message.provider, message.model);
      window = model?.contextWindow ?? 0;
      used = message.usage && calculateContextTokens(message.usage);
      for (const block of message.content) if (block.type === 'toolCall') remaining++;
      if (remaining) return;
    } else if (message.role === 'toolResult' && remaining) {
      added += estimateTokens(message);
      if (--remaining) return;
    } else return;
    const tools = start === undefined ? '' : ` • tools +${tokens(added)}/${elapsed(performance.now() - start)}`;
    const time = new Date().toISOString().slice(11, 19);
    const line = `[Pi] ctx ${used > 0 ? tokens(used + added) : '?'}/${window > 0 ? tokens(window) : '?'}${tools}${work(read?.())} • ${time} UTC`;
    return { message: { ...message, [meter]: line } };
  });
  pi.on('context_with_system', ({ messages }, ctx) => meterAllowed(ctx) ? addMeters(messages) : undefined);
}
