'use strict';
const { readOutput } = require('./output.cjs');
/** @import { Job } from './types.ts' */
/** @param {string} s */
const clean = s =>
  s.replace(
    /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)?|\x1b\[[0-?]*[ -/]*[@-~]|[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/gu,
    " ",
  );
// Read only the end of the ring. Keep exit metadata and fit the *serialized*
// line, including JSON escaping, without retaining a second artifact.
/** @param {Job} j */
function render(j) {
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

/** @param {import('@earendil-works/pi-coding-agent').ExtensionContext} ctx @param {string} text @param {'info' | 'warning'} type */
function report(ctx, text, type) {
  if (ctx.hasUI) ctx.ui.notify(text, type);
  else process.stderr.write(text + '\n');
}

module.exports = { clean, render, report };
