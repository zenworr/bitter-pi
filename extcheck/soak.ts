import { swarm } from './lib/swarm.ts';

// About 5,600 agents in 112 generations. Needs 9 GiB of free memory.
const longer = 'Pi reads a session with 10,000 more entries, and starting programs takes longer in a larger process';
const why = 'headroom over the first runs';
export default swarm({
  grows: 'generations of 50 finished agents behind the same live work',
  sizes: [10, 100],
  leads: 12,
  workers: 3,
  slow: true,
  timeout: 600,
  heapMiB: 8192,
  limits: {
    'typing while agents come and go': { worstMs: 2000, why: 'a whole generation starts at once' },
    'fix while agents edit': { growthMs: 150, why: longer },
    'one more generation': { growthMs: 700, why: longer },
    'wake for a finished agent': { growthMs: 120, why: longer },
    'fix afterwards': { growthMs: 130, why: longer },
    'CPU ms per generation': { max: 2000, why },
    'memory growth MiB': { max: 3000, why: 'about 4,500 finished agents stay in memory so that they can be resumed' },
    'memory kept after a reload MiB': { max: 512, why: 'allow the main transcript, saved agent records and reloaded extensions, not the live fleet' },
    'typing afterwards': { ms: 16, worstMs: 500, why: 'back to interactive typing after reload and cold resume' },
    'peak memory MiB': { max: 4000, why: 'the same agents and Pi itself' },
  },
});
