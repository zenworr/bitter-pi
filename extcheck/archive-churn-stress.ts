import { archiveChurn } from './lib/archive-churn.ts';

// Writes about 400 MB of synthetic sessions. Use disk-backed scratch.
export default archiveChurn({
  sizes: [1500, 12_000],
  slow: true,
  timeout: 300,
  limits: {
    'export after changes, % of the first': { max: 60, why: 'only five sessions changed; reading them all again takes about as long as the first export' },
  },
});
