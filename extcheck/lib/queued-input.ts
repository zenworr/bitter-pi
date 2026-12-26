import { contentText, fauxAssistantMessage, fauxProvider, fauxToolCall } from '@earendil-works/pi-ai';
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { latest } from './turn.ts';

export default function queuedInput(pi: ExtensionAPI) {
  const billing = fauxProvider({ provider: 'claude-code', api: 'claude-code-stream-json', models: [{ id: 'offline' }] });
  Reflect.set(globalThis, Symbol.for('extcheck:billing'), billing.state);
  const failure = fauxAssistantMessage([], { stopReason: 'error', errorMessage: 'Claude Code billing: this request was charged to usage credits.' });
  billing.setResponses([
    () => {
      pi.sendUserMessage('Corrected instruction', { deliverAs: 'steer' });
      return failure;
    },
    ({ messages }) => fauxAssistantMessage(`Handled: ${contentText(latest(messages).content)}`),
    fauxAssistantMessage(fauxToolCall('compact', {}), { stopReason: 'toolUse' }),
    async ({ messages }, options, _, model) => {
      // Unlike Claude Code, Pi's faux provider doesn't call the native payload hook itself.
      await options?.onPayload?.({ api: model.api, frames: messages.map(message => ({ message })) }, model);
      return failure;
    },
    fauxAssistantMessage('Text fallback.'),
    ({ messages }) => fauxAssistantMessage(`Resumed: ${contentText(latest(messages).content)}`),
  ]);
  pi.registerProvider(Object.assign(billing.provider, { supportsSignedCompaction: true }));
  pi.on('tool_call', event => {
    if (event.toolName === 'session') pi.sendUserMessage('Follow up', { deliverAs: 'followUp' });
  });
}
