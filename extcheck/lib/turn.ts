// Pi serializes hidden, model-facing notes as user-role messages. Scripts that
// answer a tool or assignment still need the underlying result or instruction.
export function isInput(m: any) {
  if (m.role !== 'user') return true;
  const text = typeof m.content === 'string' ? m.content : m.content?.[0]?.text;
  return !/^\[Pi\] (?:ctx |Depth \d+(?: of \d+)?\. )/.test(text);
}

export const latest = (messages: any[]) => messages.findLast(isInput);
