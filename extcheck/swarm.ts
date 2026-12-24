import { swarm } from './lib/swarm.ts';

const why = 'about three times what a slow eight-core host needs';
export default swarm({
  grows: 'generations of 14 finished agents behind the same live work',
  sizes: [4, 20],
  leads: 4,
  workers: 2,
  limits: {
    'typing while agents come and go': { worstMs: 1000, why: 'a whole generation starts at once' },
    'CPU ms per generation': { max: 2000, why },
    'memory growth MiB': { max: 160, why: '16 additional generations retain 224 resumable agents' },
    'memory kept after a reload MiB': { max: 96, why: 'allow the main transcript, saved agent records and reloaded extensions, not the live fleet' },
    'typing afterwards': { ms: 16, worstMs: 500, why: 'back to interactive typing after reload and cold resume' },
    'peak memory MiB': { max: 1200, why: 'the same agents and Pi itself' },
  },
});
