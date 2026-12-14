import { linkSync } from 'node:fs';
import { join } from 'node:path';
import { parentPort, workerData } from 'node:worker_threads';
import { locations, materialize, stamp } from './archive.mjs';

const { work, session } = workerData;
try {
  const result = materialize(locations(), work, session);
  if (!session) {
    // Pin this version even if another Pi refreshes the cache.
    const path = join(work, 'history.jsonl');
    linkSync(result.path, path);
    if (stamp(path) !== result.stamp) throw Error('Concurrent refresh. Retry.');
    result.path = path;
  }
  parentPort.postMessage({ path: result.path, count: result.count });
} catch (error) {
  // JSON.parse errors can quote transcript contents.
  throw error instanceof SyntaxError ? Error('Invalid session record.') : error;
}
