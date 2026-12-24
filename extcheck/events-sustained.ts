import load from './events-load.ts';
import type { Scenario } from 'pi-extcheck';

export default {
  ...load,
  slow: true,
  sizes: [20, 200],
  limits: {
    ...load.limits,
    'longest burst ms': { max: 6500, why: 'five seconds at 40 jobs per second plus headroom for a cold burst' },
  },
} satisfies Scenario;
