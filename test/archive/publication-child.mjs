// Run the actual archive worker in a disposable process. Only this worker's fs
// bindings are patched, and the pause is after the real data rename.
import fs from 'node:fs';
import { locations } from '../../src/archive/locations.mjs';
import { syncBuiltinESMExports } from 'node:module';
import { isMainThread, parentPort, Worker, workerData } from 'node:worker_threads';

if (isMainThread && process.send) {
  const [work, pauseAt] = process.argv.slice(2);
  const worker = new Worker(new URL('../../src/archive/worker.mjs', import.meta.url), {
    workerData: { work, pauseAt, roots: locations() },
    execArgv: pauseAt ? ['--import', import.meta.url] : [],
  });
  worker.once('message', (message) => process.send(message));
} else if (!isMainThread) {
  const { renameSync } = fs;
  fs.renameSync = (from, to) => {
    renameSync(from, to);
    if (to !== workerData.pauseAt) return;
    parentPort.postMessage('renamed');
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 30_000);
    throw Error('Publisher was not killed at the publication boundary.');
  };
  syncBuiltinESMExports();
}
