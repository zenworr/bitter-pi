import { parentPort, workerData } from 'node:worker_threads';
import { materialize } from './archive.mjs';

if (!parentPort) throw Error('Archive requires a worker thread.');
/** @type {{ work: string; session?: string; roots: import('./types.ts').Roots }} */
const { work, session, roots } = workerData;
parentPort.postMessage(materialize(roots, work, session));
