import load from './events-load.ts';
import type { Scenario } from 'pi-extcheck';

export default { ...load, slow: true, sizes: [20, 200] } satisfies Scenario;
