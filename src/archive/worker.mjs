import { parentPort, workerData } from 'node:worker_threads';
import { locations, materialize } from './archive.mjs';

if (!parentPort) throw Error('Archive requires a worker thread.');
/** @type {{ work: string; session?: string; home?: string }} */
const { work, session, home } = workerData;
parentPort.postMessage(materialize(locations(home), work, session));
