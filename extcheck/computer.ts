import { computerLoad } from './lib/computer-load.ts';

export default computerLoad({
  grows: 'agents with their own windows, accessibility nodes and events, capture size and input batches',
  sizes: [1, 16],
  timeout: 60,
  load: size => ({ agents: size, events: 512 * size, nodes: 256 * size, imageBytes: size * 128 * 1024, batches: 4 * size }),
  limits: {
    'busy desktop ms': { max: 1500, why: '16 agents plus a burst of replies and events' },
    'typing while Computer works': { growthMs: 16, ms: 32, worstMs: 500, why: 'typing should remain responsive during 16 agents plus a burst of replies and events' },
    'input recovery ms': { max: 500, why: 'dispatch, 100 ms timeout, rejection of all siblings and fresh input' },
    'reconnect ms': { max: 250, why: 'reject pending calls and ping a local socket' },
    'cancel ms': { max: 250, why: 'Escape should close live sockets without waiting for replies' },
    'typing afterwards': { growthMs: 8, ms: 16, worstMs: 250, why: 'return to frame-speed typing after cancellation' },
  },
});
