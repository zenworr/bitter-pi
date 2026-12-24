import { historyBranches } from './lib/history-branches.ts';

export default historyBranches({
  sizes: [250, 5000],
  limits: {
    'export after another prompt, % of a switch': { max: 60, why: 'only the new messages are added; a rebuilt export takes as long as after a switch' },
  },
});
