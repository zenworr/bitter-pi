import { appendFileSync } from 'node:fs';
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';

// Register after work starts. A late subscriber needs synchronous status replies,
// not replayed events. An unrelated session on the same bus must not answer.
export default function probe(pi: ExtensionAPI) {
  const record = (value: unknown) => appendFileSync('probe.jsonl', JSON.stringify(value) + '\n');
  pi.registerCommand('observe-work', {
    handler: async (_, ctx) => {
      const current = ctx.sessionManager.getSessionId();
      for (const sessionId of [current, 'another-session']) {
        for (const channel of ['agents', 'jobs', 'session']) {
          const replies: unknown[] = [];
          pi.events.emit(`bitter-pi:${channel}:status`, { sessionId, respond: (reply: unknown) => replies.push(reply) });
          record(replies);
        }
      }
      for (const event of ['agents:start', 'jobs:start', 'agents:end', 'jobs:end'])
        pi.events.on(`bitter-pi:${event}`, () => record(event));
    },
  });
}
