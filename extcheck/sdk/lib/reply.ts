import type { SDKRequest, SDKRoot, SDKTools } from 'pi-extcheck/sdk';

// A fresh prompt on a warm root still contains the previous tool receipts.
export function results({ messages }: SDKRequest) {
  return messages.slice(messages.findLastIndex(m => m.role === 'user') + 1).filter(m => m.role === 'toolResult');
}

export function answer(root: SDKRoot) {
  const last = root.session.messages.at(-1);
  if (last?.role !== 'assistant' || last.stopReason !== 'stop') throw Error('Prompt did not finish normally');
  return root.session.getLastAssistantText() ?? '';
}

export function collect(t: SDKTools, id: string) {
  if (!id) throw Error('Missing process ID');
  return t.call('wait', { completionOf: id, timeout_ms: 10000 });
}
