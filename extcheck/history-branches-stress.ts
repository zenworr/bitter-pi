import { historyBranches } from './lib/history-branches.ts';

// 200,000 entries on the shared part of the branch.
export default historyBranches({
  sizes: [5000, 50_000],
  slow: true,
  timeout: 300,
  limits: {
    'export after another prompt, % of a switch': { max: 60, why: 'only the new messages are added; a rebuilt export takes as long as after a switch' },
  },
});
