import { parentPort, workerData } from 'node:worker_threads';
import { locations, materialize } from './archive.mjs';

if (!parentPort) throw Error('Archive requires a worker thread.');
/** @type {{ work: string; session?: string }} */
const { work, session } = workerData;
try {
  parentPort.postMessage(materialize(locations(), work, session));
} catch (error) {
  // JSON.parse errors can quote transcript contents.
  throw error instanceof SyntaxError ? Error('Invalid session record.') : error;
}
