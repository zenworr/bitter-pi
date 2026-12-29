import { historyBranches } from './lib/history-branches.ts';

export default historyBranches({
  sizes: [1000, 5000],
  limits: {
    'export after a switch ms': { max: 300, why: 'write the whole branch once per switch' },
    'export after another prompt ms': { max: 100, why: 'return to incremental exports on the very next prompt' },
    'extension drift ms': { max: 40, why: 'earlier branch visits should not add work to later ones' },
    'export after another prompt, % of a switch': { max: 60, why: 'only the new messages are added; a rebuilt export takes as long as after a switch' },
  },
});
