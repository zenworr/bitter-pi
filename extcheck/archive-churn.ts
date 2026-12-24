import { archiveChurn } from './lib/archive-churn.ts';

export default archiveChurn({
  sizes: [100, 1500],
  limits: {
    'export after changes, % of the first': { max: 60, why: 'only five sessions changed; reading them all again takes about as long as the first export' },
  },
});
