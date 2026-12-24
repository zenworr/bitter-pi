import type { ContextWithSystemEvent, ExtensionAPI } from '@earendil-works/pi-coding-agent';

export const branchHistory = 'Export the current conversation branch.';
export const scriptExpiry = 'In Code Mode, the current branch transcript expires at script end.';
const note = 'The history tool includes messages and tool results from before compaction.';

// Native compaction bypasses context_with_system. Keep this note at
// the same position in both requests so the cached prefix survives later cuts.
export function addHistoryNote(
  pi: ExtensionAPI, messages: ContextWithSystemEvent['messages'], registry?: ReturnType<ExtensionAPI['getAllTools']>,
) {
  const cut = messages.findIndex((m) => m.role === 'compactionSummary');
  if (cut < 0 || !pi.getActiveTools().includes('history')) return;
  // A namesake or Agents alone cannot export the current branch.
  if (!(registry ?? pi.getAllTools()).some(t => t.name === 'history' && t.description.startsWith(branchHistory))) return;
  messages.splice(cut + 1, 0, {
    role: 'custom',
    customType: 'native-compaction:resume',
    display: false,
    timestamp: messages[cut].timestamp,
    content: note,
  });
}
