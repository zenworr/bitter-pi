import type { ContextWithSystemEvent, ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent';

export const meter = 'bitter-pi:meter';

// Resolve once per run, not once per tool. Separate SDK sessions can share
// a bus and even a session ID. Only the exact manager may answer.
export type Work = () => { jobs: number; agents: number; queued: number } | undefined;
export function workSource(pi: ExtensionAPI, ctx: ExtensionContext) {
  let source: Work | undefined;
  pi.events.emit('bitter-pi:processes:work', {
    manager: ctx.sessionManager, accept: (read: Work) => { source = read; },
  });
  return source;
}

// A filtered tool registry cannot tell us whether Session is installed.
export function sessionStatus(pi: ExtensionAPI, ctx: ExtensionContext) {
  let pending: boolean | undefined;
  pi.events.emit('bitter-pi:session:status', {
    sessionId: ctx.sessionManager.getSessionId(),
    respond: ({ continuing }: { continuing: boolean }) => { pending = continuing; },
  });
  return pending;
}

// Copilot infers the initiator from the last role. A projected user note
// must not turn a tool continuation into a user-initiated request. Pi
// doesn't expose a virtual selection's destination here.
export function meterAllowed({ model, modelRegistry }: ExtensionContext) {
  return model?.provider !== 'github-copilot' && (model?.api !== 'pi-virtual' ||
    !modelRegistry.getAvailable().some(m => m.provider === 'github-copilot'));
}

// Keep one immutable reading on the final message, not a second journal entry.
// Project it only for the model. Chat and native compaction need the same prefix.
export function addMeters(messages: ContextWithSystemEvent['messages']) {
  let cut = -Infinity, projected: typeof messages | undefined;
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i];
    if (m.role === 'compactionSummary') cut = m.timestamp;
    if ((m.role !== 'assistant' && m.role !== 'toolResult') || !(meter in m)) {
      projected?.push(m);
      continue;
    }
    const { [meter]: line, ...original } = m;
    projected ??= messages.slice(0, i);
    projected.push(original);
    if (m.timestamp > cut && typeof line === 'string' && line.startsWith('[Pi] ctx ')) {
      projected.push({ role: 'custom', customType: meter, content: line, display: false, timestamp: m.timestamp });
    }
  }
  return projected ? { messages: projected } : undefined;
}
