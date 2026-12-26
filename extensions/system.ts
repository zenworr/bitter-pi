import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { describe, policy } from '../src/system/index.ts';

export default function system(pi: ExtensionAPI) {
  // The idle /agents menu has no before_agent_start event to inherit from.
  const off = pi.events.on('bitter-pi:system:policy', reply => {
    if (typeof reply === 'function') reply(policy());
  });
  pi.on('session_shutdown', off);
  let last: string | undefined;
  pi.on('before_agent_start', ({ systemPromptOptions: options }, ctx) => {
    const policy = options.customPrompt === undefined && options.forceSystemPrompt === undefined ? 'apply' : 'skip';
    if (policy === 'apply') describe(pi, options, ctx);
    if (policy === last) return;
    last = policy;
    // Later handlers can still replace the prompt. This reports System's choice, not the final text.
    pi.events.emit('bitter-pi:system:prepared', { sessionId: ctx.sessionManager.getSessionId(), policy });
  });
}
