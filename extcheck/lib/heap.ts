import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';

// Forced collections make retained memory comparable between two settled points.
setFlagsFromString('--expose-gc');
const collect = runInNewContext('gc') as () => void;
export const heapMiB = () => { collect(); collect(); return process.memoryUsage().heapUsed / 2 ** 20; };
