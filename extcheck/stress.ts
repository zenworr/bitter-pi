import { workload } from './lib/workload.ts';

// Needs 9 GiB of free memory and disk.
const why = 'headroom over the published stress runs';
export default workload({
  grows: '1,000 subagents and 240 jobs in a 4.1 GB session with 1,800 compactions',
  sizes: [1000],
  slow: true,
  timeout: 900,
  heapMiB: 8192,
  limits: {
    'typing while they work': { worstMs: 4500, why: '1,000 subagents reply at the same moment' },
    'typing afterwards': { ms: 20, worstMs: 500, why },
    'work ms': { max: 60_000, why },
    'start ms': { max: 35_000, why },
    'session ms': { max: 1250, why: 'provisional: allow 1.25 seconds for accounting across 475,000 entries and 1,800 cuts' },
    'archive ms': { max: 10_000, why },
    'browser ms': { max: 1000, why },
    'CPU ms': { max: 85_000, why },
    'peak memory MiB': { max: 7200, why },
    'memory with all jobs MiB': { max: 8200, why },
  },
});
