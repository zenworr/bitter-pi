import { appendFileSync } from 'node:fs';
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';

// Every notification in docs/events.md, as a separate extension sees them.
// Import nothing from Bitter Pi, so these names stay independent of its source.
// Only channels that a test exercises are checked against it.
const channels = [
  'agents:start', 'agents:end', 'agents:idle',
  'jobs:start', 'jobs:end', 'jobs:changed',
  'archive:exported', 'history:exported', 'store:listed',
  'workflow:start', 'workflow:end', 'session:continuation', 'checkpoints:changed',
  'browser:connection', 'computer:used', 'system:prepared',
];

// Set BITTER_EVENTS_FILE to an absolute path. There is no default: a fixture
// loaded by accident must not write into someone's project. Subagents and
// child processes can share the file. Each row's sessionId tells them apart.
export default function consumer(pi: ExtensionAPI) {
  const file = process.env.BITTER_EVENTS_FILE;
  if (!file) return;
  let lines = '', sessionId = '', closing = false;
  function flush() {
    if (lines) appendFileSync(file!, lines);
    lines = '';
  }
  // Pi removes these after every session_shutdown handler. Unsubscribing in
  // ours could miss work that another extension is still stopping.
  for (const channel of channels) {
    const event = `bitter-pi:${channel}`;
    pi.events.on(event, data => {
      // Embedders can share one bus between sessions.
      if ((data as { sessionId: string }).sessionId !== sessionId) return;
      lines += JSON.stringify({ event, data }) + '\n';
      if (closing) flush();
    });
  }
  pi.on('session_start', (_, ctx) => { sessionId = ctx.sessionManager.getSessionId(); });
  pi.on('agent_settled', flush);
  pi.on('session_shutdown', () => { closing = true; flush(); });
}
