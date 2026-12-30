import { readOutput } from './output.ts';
import type { Job } from './types.ts';
const clean = (s: string) =>
  s.replace(
    /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)?|\x1b\[[0-?]*[ -/]*[@-~]|[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/gu,
    " ",
  );
// Read only the end of the ring. Keep exit metadata and fit the *serialized*
// line, including JSON escaping, without retaining a second artifact.
function render(j: Job) {
  const { id, state, label, bytes, reason, stopReason, exitCode, signal, error } = j;
  const from = Math.max(0, bytes - 4096);
  const tail = readOutput(j, from);
  const meta = { id, state, label: label && clean(label.slice(0, 100)), reason, stopReason, exitCode, signal, error };
  const data = { ...meta, ...tail, output: clean(tail.output), truncated: tail.truncated || !!from || undefined };
  let line = JSON.stringify(data);
  while (Buffer.byteLength(line) > 4096) {
    if (!data.output) return { ...meta, truncated: true };
    const text = data.output;
    let at = Math.ceil(text.length / 2);
    if (/[\uDC00-\uDFFF]/u.test(text[at])) at++;
    data.output = text.slice(at);
    data.truncated = true;
    line = JSON.stringify(data);
  }
  return data;
}

export { clean, render };
