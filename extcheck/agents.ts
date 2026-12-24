import { workload } from './lib/workload.ts';

const why = 'about three times what a slow eight-core host needs';
export default workload({
  grows: 'the number of subagents and jobs that run at once',
  sizes: [6, 35],
  limits: {
    'typing while they work': { worstMs: 1000, why: '35 subagents reply at the same moment' },
    'typing afterwards': { ms: 16, worstMs: 500, why: 'all agents and jobs have settled' },
    'start ms': { max: 3000, why },
    'work ms': { max: 8000, why },
    'session ms': { max: 100, why: 'provisional: keep the 16-cut Session lookup under 100 ms while agents wait' },
    'archive ms': { max: 1000, why },
    'browser ms': { max: 1000, why },
    'CPU ms': { max: 12_000, why },
    'peak memory MiB': { max: 1200, why },
    'memory with all jobs MiB': { max: 1600, why },
  },
});
