import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { describe, policy } from '../src/system/index.ts';

export default function system(pi: ExtensionAPI) {
  // The idle /agents menu has no before_agent_start event to inherit from.
  const off = pi.events.on('bitter-pi:system:policy', reply => {
    if (typeof reply === 'function') reply(policy());
  });
  pi.on('session_shutdown', off);
  pi.on('before_agent_start', ({ systemPromptOptions: options }) => {
    if (options.customPrompt !== undefined || options.forceSystemPrompt !== undefined) return;
    describe(pi, options);
  });
}
