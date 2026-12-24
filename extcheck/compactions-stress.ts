import { compactions } from './lib/compactions.ts';

// Keep the live work identical to compactions. At six times the longest saved history,
// Pi pauses for seconds during a cut. These are regression ceilings, not interactive targets.
export default compactions({
  sizes: [1800],
  measured: 24,
  typed: 12,
  slow: true,
  timeout: 900,
  heapMiB: 4096,
  limits: {
    'compact and resume': { ms: 8000, worstMs: 3000, why: 'a 360,000-entry branch takes several seconds to compact and resume' },
    'CPU per cycle ms': { max: 8000, why: 'bound CPU as well as elapsed time for five reads, the cut and resumption' },
    'later cuts slower by ms': { max: 1000, why: 'successive cuts must not add another second to the same work' },
    'heap kept beyond saved data MiB': { max: 24, why: 'one MiB of overhead per saved cycle, as in the smaller session' },
    'typing while it compacts': { ms: 250, worstMs: 4000, why: 'edits can wait behind a branch rebuild, but not a whole cycle' },
    'typing after compactions': { ms: 16, worstMs: 500, why: 'editing must recover once the last cut finishes' },
    'first turn after reopening': { ms: 1000, worstMs: 1000, why: 'the first reply after loading the saved session must resume within one second' },
  },
});
