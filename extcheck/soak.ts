import { swarm } from './lib/swarm.ts';

// About 5,600 agents in 112 generations. Needs 9 GiB of free memory.
const longer = 'Pi reads a session with 10,000 more entries, and starting programs takes longer in a larger process';
// Allow roughly 1.5× the hosted timings and their growth from 10 to 100 generations.
// Bound both: a slowdown at both sizes would otherwise pass the growth check.
export default swarm({
  grows: 'generations of 50 finished agents behind the same live work',
  sizes: [10, 100],
  leads: 12,
  workers: 3,
  slow: true,
  timeout: 600,
  heapMiB: 8192,
  limits: {
    'typing while agents come and go': { ms: 32, growthMs: 16, worstMs: 3000, why: '50 agents turn over at once; the longest block was 2,088 ms on CI and 632 ms locally' },
    'fix while agents edit': { ms: 500, growthMs: 180, why: longer },
    'one more generation': { ms: 2100, growthMs: 800, why: longer },
    'wake for a finished agent': { ms: 210, growthMs: 150, why: longer },
    'fix afterwards': { ms: 270, growthMs: 180, why: longer },
    'CPU ms per generation': { max: 2800, why: 'about 1,850 CPU ms per generation on CI' },
    'memory growth MiB': { max: 3000, why: 'about 4,500 finished agents stay in memory so that they can be resumed' },
    'memory kept after a reload MiB': { max: 512, why: 'allow the main transcript, saved agent records and reloaded extensions, not the live fleet' },
    'typing afterwards': { ms: 16, worstMs: 500, why: 'back to interactive typing after reload and cold resume' },
    'peak memory MiB': { max: 4000, why: 'the same agents and Pi itself' },
  },
});
