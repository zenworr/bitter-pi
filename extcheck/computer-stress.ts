import { computerLoad } from './lib/computer-load.ts';

// 100 agents on 200 connections, while the lead reads a 32,768-node tree and records 65,536 events.
export default computerLoad({
  sizes: [100],
  slow: true,
  timeout: 300,
  load: agents => ({ agents, events: 65_536, nodes: 32_768, imageBytes: 8 * 1024 * 1024, batches: 1000 }),
  limits: {
    'busy desktop ms': { max: 12_000, why: '100 agents plus a large burst of replies and events' },
    'typing while Computer works': { ms: 50, worstMs: 2000, why: 'typing should remain responsive during 100 agents plus a large burst of replies and events' },
    'input recovery ms': { max: 2000, why: 'dispatch, 100 ms timeout, rejection of all siblings and fresh input' },
    'reconnect ms': { max: 250, why: 'reject pending calls and ping a local socket' },
    'cancel ms': { max: 250, why: 'Escape should close live sockets without waiting for replies' },
    'typing afterwards': { ms: 16, worstMs: 250, why: 'return to frame-speed typing after cancellation' },
  },
});
