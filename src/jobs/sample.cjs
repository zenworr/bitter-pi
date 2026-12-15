'use strict';
const { isDeepStrictEqual } = require('node:util');
const { Worker } = require('node:worker_threads');
const projector = require.resolve('./project.mjs');
/** @import { AgentToolResult } from '@earendil-works/pi-agent-core' */
/** @import { JsonValue } from '@earendil-works/pi-ai' */

// Compare what jq sees, ignoring object key order.
/** @param {JsonValue} value @param {string} baseline */
function changed(value, baseline) {
  const json = JSON.stringify(value);
  if (json === baseline) return '';
  if (json.length === baseline.length && (json[0] === '{' || json[0] === '[') &&
      isDeepStrictEqual(JSON.parse(json), JSON.parse(baseline))) return '';
  return json;
}

/** @param {AgentToolResult<unknown>} r @returns {JsonValue} */
function sampleValue(r, isError = false) {
  if (!isError && r.structuredContent !== undefined) return r.structuredContent;
  const text = r.content?.filter(b => b.type === 'text').map(b => b.text).join('\n') ?? '';
  return isError ? text || (r.structuredContent ?? 'Tool returned an error') : text;
}

/** @param {string} filter @param {JsonValue} value @param {AbortSignal} signal @returns {Promise<string>} */
function project(filter, value, signal) {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const worker = new Worker(projector, { workerData: { filter, value }, execArgv: [] });
    const abort = () => worker.postMessage(null);
    signal.addEventListener('abort', abort, { once: true });
    /** @type {string | undefined} */ let hit;
    /** @type {unknown} */ let error;
    worker.once('message', (/** @type {unknown} */ msg) => {
      if (!msg || typeof msg !== 'object') return;
      if ('error' in msg && typeof msg.error === 'string') error = Error(msg.error);
      else if ('hit' in msg && typeof msg.hit === 'string') hit = msg.hit;
    });
    worker.once('error', e => { error = e; });
    worker.once('exit', () => {
      signal.removeEventListener('abort', abort);
      if (signal.aborted || error || hit === undefined)
        reject(signal.reason ?? error ?? Error('projection interrupted'));
      else resolve(hit);
    });
  });
}

module.exports = { changed, sampleValue, project };
