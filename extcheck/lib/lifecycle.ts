import { appendFileSync } from 'node:fs';
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';

// Observe the public bus like a second extension, not the process managers.
export default function observe(pi: ExtensionAPI) {
  for (const phase of ['start', 'end', 'idle']) {
    pi.events.on(`bitter-pi:agents:${phase}`, data => {
      pi.events.emit('bitter-pi:agents:status', (status: unknown) => {
        appendFileSync('lifecycle.jsonl', JSON.stringify({ phase, data, status }) + '\n');
      });
    });
  }
  pi.events.on('bitter-pi:jobs:changed', data => {
    const { sessionId } = data as { sessionId: string };
    pi.events.emit('bitter-pi:jobs:status', { sessionId, respond(status: unknown) {
      appendFileSync('activity.jsonl', JSON.stringify({ data, status }) + '\n');
    } });
  });
}
