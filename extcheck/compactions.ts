import { compactions } from './lib/compactions.ts';

export default compactions({
  sizes: [16, 296], // 296 is the longest real session in our audit.
  measured: 24,
  typed: 12,
  timeout: 240,
  limits: {
    'compact and resume': { ms: 1000, growthMs: 900, why: 'allow one second for five file reads, a native cut over a 60,000-entry branch and a resumed answer' },
    'CPU per cycle ms': { max: 1200, why: 'one busy core plus background compilation and collection' },
    'later cuts slower by ms': { max: 150, why: 'additional cuts should not add another branch rebuild per cycle' },
    'heap kept beyond saved data MiB': { max: 24, why: 'allow one MiB of overhead per saved cycle, not retained requests' },
    'typing while it compacts': { ms: 50, growthMs: 33, why: 'allow two extra frames while Pi rebuilds the active context' },
    'typing after compactions': { ms: 16, why: 'return to one frame per edit after the last answer' },
    'first turn after reopening': { ms: 250, growthMs: 150, why: 'the first prompt after loading the saved session must resume from the last cut' },
  },
});
