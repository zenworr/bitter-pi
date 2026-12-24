import { archiveChurn } from './lib/archive-churn.ts';

// Writes about 400 MB of synthetic sessions. Use disk-backed scratch.
export default archiveChurn({
  sizes: [1500, 12_000],
  slow: true,
  timeout: 300,
  limits: {
    'first export ms': { max: 5000, why: 'read all saved sessions once, including tool output' },
    'unchanged export ms': { max: 1000, why: 'the other profile can reuse the same snapshot' },
    'export after changes ms': { max: 1200, why: 'refresh the index and copy unchanged ranges' },
    'unchanged after churn ms': { max: 1000, why: 'return to a warm cache after the changes stop' },
    'refresh drift ms': { max: 400, why: 'each round changes just five sessions' },
    'export after changes, % of the first': { max: 60, why: 'only five sessions changed; reading them all again takes about as long as the first export' },
  },
});
