import { browserLoad } from './lib/browser-load.ts';

export default browserLoad({
  grows: 'agents with their own tabs, debugger events, page nodes, reply size and unanswered clicks',
  sizes: [1, 16],
  timeout: 60,
  load: size => ({ agents: size, events: 2048 * size, nodes: 256 * size, bodyBytes: size * 256 * 1024, imageBytes: size * 128 * 1024, actions: 8 * size }),
  limits: {
    'busy tab ms': { max: 1000, why: '16 agents plus a burst of replies and events' },
    'typing while Browser works': { growthMs: 16, ms: 32, worstMs: 500, why: 'typing should remain responsive during 16 agents plus a burst of replies and events' },
    'settle clicks ms': { max: 100, why: '128 pending clicks should settle within a tenth of a second' },
    'reconnect ms': { max: 250, why: 'open and ping a local socket' },
    'drop to ready ms': { max: 250, why: 'bound the whole interruption, including error delivery' },
    'cancel ms': { max: 250, why: 'Escape should close live sockets without waiting for replies' },
    'typing afterwards': { growthMs: 8, ms: 16, worstMs: 250, why: 'return to frame-speed typing after cancellation' },
  },
});
