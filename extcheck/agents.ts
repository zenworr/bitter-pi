import { workload } from './lib/workload.ts';

export default workload({
  grows: 'the number of subagents and jobs that run at once',
  sizes: [6, 60],
  limits: {
    'typing while they work': { worstMs: 1000, why: '60 subagents reply at the same moment' },
  },
});
