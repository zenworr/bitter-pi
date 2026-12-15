import { parentPort, workerData } from 'node:worker_threads';
import { locations, materialize } from './archive.mjs';

const { work, session } = workerData;
try {
  parentPort.postMessage(materialize(locations(), work, session));
} catch (error) {
  // JSON.parse errors can quote transcript contents.
  throw error instanceof SyntaxError ? Error('Invalid session record.') : error;
}
