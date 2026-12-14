import { parentPort, workerData as pattern } from 'node:worker_threads';
parentPort.on('message', (batch) => {
  const hits = [];
  for (const [i, { text, label }] of batch.entries()) {
    const index = text.search(pattern);
    if (index >= 0 || pattern.test(label)) hits.push([i, Math.max(0, index)]);
  }
  parentPort.postMessage(hits);
});
