import { browserLoad } from './lib/browser-load.ts';

// 100 agents and a job on their own connections, while one tab sends a million events and a 48 MiB reply.
export default browserLoad({
  sizes: [100],
  slow: true,
  timeout: 300,
  load: agents => ({ agents, events: 1_048_576, nodes: 65_536, bodyBytes: 48 * 1024 * 1024, imageBytes: 8 * 1024 * 1024, actions: 2000 }),
  limits: {
    'busy tab ms': { max: 12_000, why: '100 agents plus a large burst of replies and events' },
    'typing while Browser works': { ms: 50, worstMs: 2000, why: 'typing should remain responsive during 100 agents plus a large burst of replies and events' },
    'settle clicks ms': { max: 1000, why: 'half a millisecond per pending Code Mode call, including error delivery' },
    'reconnect ms': { max: 250, why: 'open and ping a local socket' },
    'drop to ready ms': { max: 1250, why: 'bound the whole interruption, including error delivery' },
    'cancel ms': { max: 250, why: 'Escape should close live sockets without waiting for replies' },
    'typing afterwards': { ms: 16, worstMs: 250, why: 'return to frame-speed typing after cancellation' },
  },
});
