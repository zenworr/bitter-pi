import { historyBranches } from './lib/history-branches.ts';

// 200,000 entries on the shared part of the branch.
export default historyBranches({
  sizes: [5000, 50_000],
  slow: true,
  timeout: 300,
  limits: {
    'export after a switch ms': { max: 3000, why: 'write the whole branch once per switch' },
    'export after another prompt ms': { max: 800, why: 'return to incremental exports on the very next prompt' },
    'extension drift ms': { max: 300, why: 'earlier branch visits should not add work to later ones' },
    'export after another prompt, % of a switch': { max: 60, why: 'only the new messages are added; a rebuilt export takes as long as after a switch' },
  },
});
