import type { ContextWithSystemEvent } from '@earendil-works/pi-coding-agent';

export const correction = 'bitter-pi:compaction';
type Messages = ContextWithSystemEvent['messages'];

// Pi freezes custom prompt sections after the first tool round. If the model or
// settings change later, remember the update with the response that saw it. On
// replay it belongs just before that response, including in a native checkpoint.
export function replayFacts(messages: Messages, current?: string) {
  let fact: string | null | undefined, cut = -Infinity;
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i];
    if (m.role === 'system' && m.sections?.bitter_compaction !== undefined) fact = m.sections.bitter_compaction;
    if (m.role === 'compactionSummary') cut = m.timestamp;
    if (m.role !== 'assistant' || !(correction in m)) continue;
    const { [correction]: saved, ...original } = m;
    messages[i] = original;
    if (m.timestamp > cut && fact && typeof saved === 'string') {
      fact = saved;
      messages.splice(i, 0, update(fact, messages[i - 1]?.timestamp));
      i++;
    }
  }
  if (current && fact && fact !== current) {
    messages.push(update(current, messages.at(-1)?.timestamp));
    return current;
  }
}

function update(bitter_compaction: string, timestamp = 0) {
  return { role: 'system' as const, content: '', sections: { bitter_compaction }, timestamp };
}
